/**
 * RecordingOrchestrator — top-level FSM that drives a recording session.
 *
 * Architecture: §5 (Orchestrator owns "hotkey/IPC/meeting-detect → start/stop
 * calls into AudioCaptureService, manages session lifecycle"), §7 (audio
 * subsystem), §7.10 (sleep), §7.11 (VAD via ChunkWriter).
 *
 * State machine:
 *   idle → starting → recording → stopping → idle
 *
 * Public surface (called from IPC, hotkey, meeting-detect):
 *   startDictation() / startMeeting({ title? }) → sessionId
 *   stop()
 *   handleAudioMessage(msg)  — wired by AudioProcessLink.on
 *
 * Internal driver:
 *   The audio-process emits `rotation_due` once the current chunk has
 *   accumulated `chunkRotationIntervalMs()` of NEW audio (overlap prepend
 *   excluded), measured on the audio clock — not wall-clock. We respond by
 *   closing the current chunk and opening the next one with a 2 s
 *   overlap-prefix, which the audio-process populates from its rolling tail.
 *
 * Crash safety: every state change persists through JobStore before any user
 * acknowledgement. A killed process at any point leaves recoverable rows
 * (§11.5) — the orchestrator never trusts in-memory state at next launch.
 */

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import type { ChunkWriter } from './ChunkWriter';
import type { ModeBehavior } from './modes/ModeBehavior';
import { DictationModeBehavior, DICTATION_HARD_CAP_MS } from './modes/DictationModeBehavior';
import { MeetingModeBehavior, MEETING_HARD_CAP_MS } from './modes/MeetingModeBehavior';
import type { AudioProcessLink } from './AudioProcessLink';
import type { JobStore } from '@core/storage/JobStore';
import type { Clock } from '@core/util/Clock';
import { type Logger, noopLogger } from '@core/observability/Logger';
import type { AudioToMain } from '@audio-process/protocol';

export type OrchestratorState = 'idle' | 'starting' | 'recording' | 'stopping';

/** Renderer-facing snapshot emitted via the `state_changed` event. */
export interface OrchestratorStateChange {
  readonly state: OrchestratorState;
  readonly mode: 'idle' | 'dictation' | 'meeting';
  readonly sessionId: string | null;
  readonly elapsedMs: number;
}

export interface RecordingOrchestratorDeps {
  readonly store: JobStore;
  readonly chunkWriter: ChunkWriter;
  readonly link: AudioProcessLink;
  readonly clock: Clock;
  readonly logger?: Logger;
  /**
   * Returns the user-configured input device UID (from settings), or null to
   * follow the system default. Called fresh at every session start so a
   * picker change takes effect on the next recording without an app restart.
   * For mid-session hot-swap use `setMicDevice` (called by main on
   * SETTINGS_SET while recording).
   */
  readonly getMicDeviceId?: () => string | null;
}

interface ActiveSession {
  readonly sessionId: string;
  readonly mode: 'dictation' | 'meeting';
  readonly behavior: ModeBehavior;
  readonly startedAt: number;
  chunkIdx: number;
  /** The chunk currently open in audio-process (and ChunkWriter). */
  currentChunkId: string;
  currentChunkStartMs: number;
  /**
   * Overlap-prefix that was prepended to the current chunk's file. Needed so
   * tickRotation can compute the true end-of-new-content for this chunk —
   * `endMs = currentChunkStartMs + currentChunkOverlapMs + new-audio-target`.
   * Without this, every chunk after the first would drift 2 s earlier than
   * the audio-clock-driven rotation actually fires.
   */
  currentChunkOverlapMs: number;
}

export class RecordingOrchestrator {
  private readonly store: JobStore;
  private readonly chunkWriter: ChunkWriter;
  private readonly link: AudioProcessLink;
  private readonly clock: Clock;
  private readonly logger: Logger;

  private stateInternal: OrchestratorState = 'idle';
  private active: ActiveSession | null = null;
  private readonly emitter = new EventEmitter();
  /**
   * In-flight closeChunk promises. Tracked so `drainPendingChunkCloses` can
   * await them — used by tests (to observe the encode-and-persist outcome)
   * and by app shutdown (so we don't tear down a process while ffmpeg is
   * still writing a `.webm`). Each entry self-removes from the set when it
   * settles.
   */
  private readonly pendingCloses = new Set<Promise<unknown>>();
  /**
   * Wall-clock timer that fires when a dictation session reaches the hard
   * cap (DICTATION_HARD_CAP_MS = 5 min). On fire we emit
   * `'dictation_limit_reached'` and call `stop('dictation_limit')`. Cleared
   * whenever a session ends/pauses/cancels by any other path so we don't
   * fire a stale callback against the next session.
   */
  private dictationLimitTimer: NodeJS.Timeout | null = null;
  /**
   * Wall-clock timer that fires when a meeting session reaches the 15-hour
   * hard cap (MEETING_HARD_CAP_MS). On fire we emit `'meeting_limit_reached'`
   * and call `stop('meeting_limit')`. Armed at meeting start; cleared on every
   * other end/pause/cancel path; re-armed for the REMAINING time on a
   * sleep/device-loss resume so the cap stays anchored to the original start
   * (unlike the dictation cap, which never re-arms — the meeting cap is a hard
   * resource ceiling and must not be bypassable by a pause).
   */
  private meetingLimitTimer: NodeJS.Timeout | null = null;
  /**
   * Set by mic_rebound; consumed by the next beginChunk so the chunk row is
   * stamped with device_boundary=true. Cleared after use. Persists across
   * the rebind→next-rotation gap because beginChunk is the only place we
   * actually need it — there's no per-chunk update path otherwise.
   */
  private pendingDeviceBoundary = false;

  private readonly getMicDeviceId: (() => string | null) | undefined;

  /** Construct with deps; subscribes to AudioProcessLink for audio events. */
  constructor(deps: RecordingOrchestratorDeps) {
    this.store = deps.store;
    this.chunkWriter = deps.chunkWriter;
    this.link = deps.link;
    this.clock = deps.clock;
    this.logger = deps.logger ?? noopLogger;
    this.getMicDeviceId = deps.getMicDeviceId;
    this.link.on((msg) => this.handleAudioMessage(msg));
  }

  /**
   * Mid-session device hot-swap. main calls this from SETTINGS_SET when the
   * user picks a different input device while a recording is in flight.
   * The audio-process forwards to native, which emits `mic_rebound` after
   * the swap; the next chunk after that boundary is marked
   * `device_boundary=true`.
   */
  setMicDevice(deviceId: string | null): void {
    if (this.stateInternal !== 'recording') return;
    this.link.send({
      type: 'set_mic_device',
      ...(deviceId ? { micDeviceId: deviceId } : {}),
    });
  }

  /**
   * Subscribe to `state_changed` events. Fires whenever the FSM transitions
   * (idle → starting → recording → stopping → idle). The composition root
   * forwards these to the renderer via `IpcBridgeMain.broadcast`.
   */
  on(event: 'state_changed', cb: (change: OrchestratorStateChange) => void): void {
    this.emitter.on(event, cb);
  }

  /** Snapshot the current state for broadcast. */
  snapshot(): OrchestratorStateChange {
    const a = this.active;
    return {
      state: this.stateInternal,
      mode: a?.mode ?? 'idle',
      sessionId: a?.sessionId ?? null,
      elapsedMs: a ? this.clock.now() - a.startedAt : 0,
    };
  }

  /** Internal helper: set state and emit the change event. */
  private setState(next: OrchestratorState): void {
    this.stateInternal = next;
    this.emitter.emit('state_changed', this.snapshot());
  }

  /** Current FSM state. */
  get state(): OrchestratorState {
    return this.stateInternal;
  }

  /** Active session id (if any). */
  get currentSessionId(): string | null {
    return this.active?.sessionId ?? null;
  }

  // ─── Public start/stop ───────────────────────────────────────────────────

  /** Start a dictation session; returns the new sessionId. */
  startDictation(opts: { title?: string } = {}): string {
    return this.startSession('dictation', new DictationModeBehavior(), opts.title ?? null);
  }

  /** Start a meeting session; returns the new sessionId. */
  startMeeting(opts: { title?: string } = {}): string {
    return this.startSession('meeting', new MeetingModeBehavior(), opts.title ?? null);
  }

  /** Stop the active session. Closes the current chunk, ends the session. */
  stop(reason: string = 'user'): void {
    if (!this.active || this.stateInternal === 'stopping') return;
    // Cancel the dictation cap timer if it's pending — anything that ends
    // the session naturally (user stop, force_cap, etc.) supersedes the cap.
    this.clearDictationLimit();
    this.clearMeetingLimit();
    const elapsed = this.clock.now() - this.active.startedAt;
    // Phantom-cancel path: the user released the hotkey so fast that there's
    // effectively no recording. Don't persist anything — delete the session
    // row (CASCADE-drops chunks/transcripts that haven't been inserted yet
    // anyway), abort the in-progress WAV writer, and skip the chunk_closed
    // round-trip with audio-process. The eventual chunk_closed (which may
    // arrive seconds later if the native mic engine is slow) is harmless:
    // ChunkWriter.closeChunk will throw on unknown-chunkId (the abort path
    // removed it from active), which the orchestrator's audioLink hook
    // already catches and ignores.
    if (reason === 'user' && elapsed < RecordingOrchestrator.PHANTOM_HOLD_THRESHOLD_MS) {
      this.cancelPhantom(elapsed);
      return;
    }
    this.setState('stopping');
    const a = this.active;

    // Send close_chunk; audio-process will reply with chunk_closed which the
    // handler below routes to ChunkWriter.closeChunk. Send stop_session after
    // so audio-process tears down capture sources cleanly.
    const endMs = this.clock.now() - a.startedAt;
    this.link.send({ type: 'close_chunk', chunkId: a.currentChunkId, endMs });
    this.link.send({ type: 'stop_session' });

    this.store.endSession(a.sessionId, this.clock.now(), reason);
    this.logger.info('session stopped', { sessionId: a.sessionId, reason });
    this.active = null;
    this.setState('idle');
  }

  /**
   * Holds shorter than this trigger the phantom-cancel path: no DB rows,
   * no WAV file, no upload, no spinner. Matches the threshold the HUD
   * uses in TranscriptionUx — both layers gate at the same boundary so
   * they always agree on what counts as a phantom.
   */
  private static readonly PHANTOM_HOLD_THRESHOLD_MS = 500;

  /**
   * Tear down an active session as if it never happened. Used for
   * accidental hotkey hair-triggers; see `stop()` for the gating logic.
   */
  private cancelPhantom(elapsedMs: number): void {
    if (!this.active) return;
    this.clearDictationLimit();
    this.clearMeetingLimit();
    const a = this.active;
    this.setState('stopping');
    // Tear down audio-process capture; no close_chunk because we're discarding
    // the chunk locally rather than persisting it.
    this.link.send({ type: 'stop_session' });
    // Drop the in-progress WAV file + writer state.
    this.chunkWriter.abortChunk(a.currentChunkId);
    // CASCADE: deleting the session removes the (not-yet-inserted) chunks
    // and transcripts referencing it.
    this.store.deleteSession(a.sessionId);
    this.logger.info('session cancelled (phantom hold)', {
      sessionId: a.sessionId,
      elapsedMs,
    });
    this.active = null;
    this.setState('idle');
  }

  /**
   * Suspend the active session for sleep (§7.10). Closes the current chunk,
   * tears down audio-process, marks the session `paused_by_sleep` (NOT ended,
   * so it can be resumed within the resume window). Returns the sessionId so
   * the caller can show a resume prompt on wake.
   *
   * Stashes a `pendingSleepResume` snapshot (mode/behavior/chunkIdx/pausedAt)
   * so a subsequent `resumeFromSleep()` continues the SAME session — same id,
   * mode, and timeline — instead of starting a fresh, unrelated recording.
   * The snapshot is in-memory only: if the app is quit while asleep it's lost,
   * and the row falls through to the launch-time recovery sweep.
   *
   * A second `suspend` with no active recording is a no-op that preserves the
   * existing snapshot (we only overwrite it when there's a live session to
   * pause), so back-to-back suspend events can't strand the first one.
   */
  pauseForSleep(): string | null {
    if (!this.active || this.stateInternal !== 'recording') return null;
    this.clearDictationLimit();
    this.clearMeetingLimit();
    this.setState('stopping');
    const a = this.active;

    const endMs = this.clock.now() - a.startedAt;
    this.link.send({ type: 'close_chunk', chunkId: a.currentChunkId, endMs });
    this.link.send({ type: 'stop_session' });

    const pausedAt = this.clock.now();
    // Mark paused_by_sleep BEFORE clearing local state, so a crash mid-suspend
    // still leaves a session row the recovery sweep can reason about (§11.5).
    try {
      this.store.markSessionPausedBySleep(a.sessionId, pausedAt);
    } catch (e) {
      this.logger.warn('markSessionPausedBySleep failed', { err: String(e) });
    }
    this.logger.info('session paused by sleep', { sessionId: a.sessionId });
    const sid = a.sessionId;
    // Snapshot for resumeFromSleep — mirror of pendingResume (device loss).
    this.pendingSleepResume = {
      sessionId: sid,
      mode: a.mode,
      behavior: a.behavior,
      startedAt: a.startedAt,
      chunkIdx: a.chunkIdx,
      pausedAt,
    };
    this.active = null;
    this.setState('idle');
    return sid;
  }

  /** How long after sleep a paused session may still be resumed. Past this,
   *  the wake handler ends it instead of prompting. Matches the recovery
   *  sweep's `sleepTimeoutMs` (DEFAULT_RECOVERY_OPTIONS) so the running-app
   *  and next-launch paths agree on what counts as stale. */
  static readonly SLEEP_RESUME_WINDOW_MS = 30 * 60 * 1000;

  /**
   * Snapshot kept across pauseForSleep → resumeFromSleep so the session can
   * continue with the same id, mode, and chunk index. In-memory only (see
   * pauseForSleep); a process restart drops it.
   */
  private pendingSleepResume: {
    sessionId: string;
    mode: 'dictation' | 'meeting';
    behavior: ModeBehavior;
    startedAt: number;
    chunkIdx: number;
    pausedAt: number;
  } | null = null;

  /**
   * Decide what to do with a sleep-paused session when the Mac wakes. Called
   * by PowerMonitorAdapter on the `resume` event.
   *
   *   - no pending session            → null (nothing was paused by sleep)
   *   - paused ≤ window ago           → 'prompt' (caller shows the resume banner)
   *   - paused > window ago (stale)   → end the session now ('sleep_timeout'),
   *                                     drop the snapshot, return 'expired'
   *
   * `remainingMs` (for the 'prompt' case) is how long the offer stays valid —
   * the caller arms a safety timer for it so a session never lingers paused if
   * the user neither resumes nor dismisses (e.g. the HUD was torn down).
   */
  resolveSleepOnWake():
    | { decision: 'prompt'; sessionId: string; remainingMs: number }
    | { decision: 'expired'; sessionId: string }
    | null {
    const p = this.pendingSleepResume;
    if (!p) return null;
    const age = this.clock.now() - p.pausedAt;
    if (age > RecordingOrchestrator.SLEEP_RESUME_WINDOW_MS) {
      this.pendingSleepResume = null;
      this.endSleepPaused(p.sessionId, 'sleep_timeout');
      return { decision: 'expired', sessionId: p.sessionId };
    }
    return {
      decision: 'prompt',
      sessionId: p.sessionId,
      remainingMs: RecordingOrchestrator.SLEEP_RESUME_WINDOW_MS - age,
    };
  }

  /** Read-only peek at the pending sleep-resume snapshot (id + mode), or null.
   *  main uses it to gate the mic permission with the original mode and to
   *  sanity-check the sessionId echoed back from the HUD. */
  peekSleepResume(): { sessionId: string; mode: 'dictation' | 'meeting' } | null {
    const p = this.pendingSleepResume;
    return p ? { sessionId: p.sessionId, mode: p.mode } : null;
  }

  /**
   * End a sleep-paused session without resuming it — the user clicked "End",
   * the resume banner timed out, the wake-time window expired, or a safety
   * timer fired. CAS on `paused_by_sleep` in the store, so it's a harmless
   * no-op if the session was already resumed/ended. Clears the snapshot when
   * it matches so a later resume can't pick up a dead session.
   */
  endSleepPaused(sessionId: string, reason: string = 'sleep_declined'): void {
    if (this.pendingSleepResume?.sessionId === sessionId) {
      this.pendingSleepResume = null;
    }
    try {
      const ended = this.store.endSleepPausedSession(sessionId, this.clock.now(), reason);
      if (ended > 0) {
        this.logger.info('sleep-paused session ended', { sessionId, reason });
      }
    } catch (e) {
      this.logger.warn('endSleepPaused failed', { sessionId, err: String(e) });
    }
  }

  /**
   * Drop any pending resume snapshot (sleep OR device-loss) referencing
   * `sessionId`. Called when a paused session is deleted out from under the
   * orchestrator (e.g. the user deletes it from the Notes list): without this,
   * a later wake / device-reconnect could try to resume a session whose rows
   * have been removed. Idempotent — no-op when nothing references the id.
   */
  forgetPausedSession(sessionId: string): void {
    if (this.pendingSleepResume?.sessionId === sessionId) {
      this.pendingSleepResume = null;
    }
    if (this.pendingResume?.sessionId === sessionId) {
      this.pendingResume = null;
    }
  }

  /**
   * Resume a session that was paused by sleep. Continuation of the SAME
   * session (id/mode/timeline preserved) — the sleep analogue of
   * `resumeFromDeviceLoss`. Re-issues start_session to audio-process and opens
   * a fresh chunk marked `sleep_boundary=true` (so ASR doesn't splice across
   * the sleep gap). Anchors the audio clock to the last chunk's end_ms so the
   * HUD timer and transcript timeline stay continuous. Flips the row back to
   * 'active'. Returns the resumed sessionId, or null if there's no pending
   * snapshot / the FSM isn't idle.
   */
  resumeFromSleep(): string | null {
    if (!this.pendingSleepResume) return null;
    if (this.stateInternal !== 'idle' || this.active) return null;
    const p = this.pendingSleepResume;
    this.pendingSleepResume = null;

    this.setState('starting');
    try {
      this.store.markSessionActive(p.sessionId);
    } catch (e) {
      this.logger.warn('markSessionActive (sleep resume) failed', { err: String(e) });
    }

    // Anchor to where audio actually stopped (last chunk's end_ms), not
    // wall-clock-since-start — nothing was captured while asleep. Same
    // reasoning as resumeFromDeviceLoss.
    const resumeAtMs = this.store.getMaxChunkEndMsForSession(p.sessionId);

    // Re-read the configured device fresh (it may have changed while asleep);
    // null follows the system default, same as a cold start.
    const micDeviceId = this.getMicDeviceId?.() ?? null;
    this.link.send({
      type: 'start_session',
      sessionId: p.sessionId,
      mode: p.mode,
      enableSystemAudio: p.behavior.enableSystemAudio,
      sampleRate: 16_000,
      audioClockStartMs: resumeAtMs,
      ...(micDeviceId ? { micDeviceId } : {}),
    });

    const chunkId = randomUUID();
    const nextIdx = p.chunkIdx + 1;
    this.chunkWriter.beginChunk({
      chunkId,
      sessionId: p.sessionId,
      idx: nextIdx,
      source: p.mode === 'dictation' ? 'mic' : 'mixed',
      startMs: resumeAtMs,
      overlapPrefixMs: 0,
      deviceBoundary: false,
      sleepBoundary: true,
    });
    this.link.send({
      type: 'open_chunk',
      chunkId,
      startMs: resumeAtMs,
      overlapPrefixMs: 0,
      ...(p.behavior.enableChunkRotation
        ? { newAudioTargetMs: p.behavior.chunkRotationIntervalMs(nextIdx) }
        : {}),
    });

    this.active = {
      sessionId: p.sessionId,
      mode: p.mode,
      behavior: p.behavior,
      startedAt: p.startedAt,
      chunkIdx: nextIdx,
      currentChunkId: chunkId,
      currentChunkStartMs: resumeAtMs,
      currentChunkOverlapMs: 0,
    };
    this.setState('recording');
    // NB: we intentionally don't re-arm the dictation hard cap here, matching
    // resumeFromDeviceLoss — a resumed session continues under user control.
    // The MEETING cap is different: it's a hard resource ceiling, so we re-arm
    // it for the time remaining against the original startedAt (a non-positive
    // remainder fires on the next tick — the session already outlived the cap
    // while asleep).
    if (p.mode === 'meeting') {
      this.scheduleMeetingLimit(p.sessionId, MEETING_HARD_CAP_MS - (this.clock.now() - p.startedAt));
    }
    this.logger.info('session resumed after sleep', { sessionId: p.sessionId, resumeAtMs });
    return p.sessionId;
  }

  /**
   * Sibling of `pauseForSleep` for the device-disappeared case: the user
   * pinned a specific input device and that device went away (BT off, USB
   * unplugged). Same shape — close chunk, tear down audio-process,
   * mark the session row paused_by_device_loss. Emits a `device_lost`
   * event so main can prompt the user from the HUD. Returns the sessionId.
   */
  pauseForDeviceLoss(reason: string = 'device_disappeared'): string | null {
    if (!this.active || this.stateInternal !== 'recording') return null;
    this.clearDictationLimit();
    this.clearMeetingLimit();
    this.setState('stopping');
    const a = this.active;

    const endMs = this.clock.now() - a.startedAt;
    this.link.send({ type: 'close_chunk', chunkId: a.currentChunkId, endMs });
    this.link.send({ type: 'stop_session' });

    try {
      this.store.markSessionPausedByDeviceLoss(a.sessionId, this.clock.now());
    } catch (e) {
      this.logger.warn('markSessionPausedByDeviceLoss failed', { err: String(e) });
    }
    this.logger.info('session paused by device loss', {
      sessionId: a.sessionId,
      reason,
    });
    const sid = a.sessionId;
    const pausedMode = a.mode;
    const pausedBehavior = a.behavior;
    const pausedStartedAt = a.startedAt;
    const pausedChunkIdx = a.chunkIdx;
    this.active = null;
    this.setState('idle');
    // Stash enough state to resume; emit the event so main can drive the UI.
    this.pendingResume = {
      sessionId: sid,
      mode: pausedMode,
      behavior: pausedBehavior,
      startedAt: pausedStartedAt,
      chunkIdx: pausedChunkIdx,
      reason,
    };
    this.emitter.emit('device_lost', { sessionId: sid, mode: pausedMode, reason });
    return sid;
  }

  /**
   * Resume a session that was paused by device loss. Caller passes the
   * (possibly new) deviceId — null = follow system default. Re-issues
   * start_session to audio-process with the new device, opens a fresh
   * chunk marked `device_boundary=true`. Flips the session row back to
   * 'active'.
   */
  resumeFromDeviceLoss(deviceId: string | null): string | null {
    if (!this.pendingResume) return null;
    if (this.stateInternal !== 'idle' || this.active) return null;
    const p = this.pendingResume;
    this.pendingResume = null;

    this.setState('starting');
    try {
      this.store.markSessionActive(p.sessionId);
    } catch (e) {
      this.logger.warn('markSessionActive (resume) failed', { err: String(e) });
    }

    // Anchor resume to where audio actually stopped, NOT wall-clock elapsed.
    // The user's device-loss UI took some time; nothing was captured during
    // that interval. Stamping the next chunk at wall-clock-elapsed-since-start
    // would surface a visible gap on the transcript list (e.g. 0:26 → 0:37)
    // and the HUD timer would jump backwards to 0:00 since the audio-process
    // resets its `samplesEmitted` on every start_session.
    //
    // Use the previous chunk's end_ms as the audio-clock anchor — it's the
    // last value the audio-process actually wrote out, so it's continuous
    // with what the user saw on the timer at pause. Pass it to the audio
    // process via `audioClockStartMs` so it seeds `samplesEmitted` and the
    // HUD timer keeps reading the same value across the resume boundary.
    const resumeAtMs = this.store.getMaxChunkEndMsForSession(p.sessionId);

    this.link.send({
      type: 'start_session',
      sessionId: p.sessionId,
      mode: p.mode,
      enableSystemAudio: p.behavior.enableSystemAudio,
      sampleRate: 16_000,
      audioClockStartMs: resumeAtMs,
      ...(deviceId ? { micDeviceId: deviceId } : {}),
    });

    const chunkId = randomUUID();
    const nextIdx = p.chunkIdx + 1;
    this.chunkWriter.beginChunk({
      chunkId,
      sessionId: p.sessionId,
      idx: nextIdx,
      source: p.mode === 'dictation' ? 'mic' : 'mixed',
      startMs: resumeAtMs,
      overlapPrefixMs: 0,
      deviceBoundary: true,
      sleepBoundary: false,
    });
    this.link.send({
      type: 'open_chunk',
      chunkId,
      startMs: resumeAtMs,
      overlapPrefixMs: 0,
      // Resume is a continuation: this chunk is idx >= 1, so it gets the
      // steady (post-first) target — 60 s for meetings. Index-aware via the
      // behavior keeps the policy in one place.
      ...(p.behavior.enableChunkRotation
        ? { newAudioTargetMs: p.behavior.chunkRotationIntervalMs(nextIdx) }
        : {}),
    });

    this.active = {
      sessionId: p.sessionId,
      mode: p.mode,
      behavior: p.behavior,
      startedAt: p.startedAt,
      chunkIdx: nextIdx,
      currentChunkId: chunkId,
      currentChunkStartMs: resumeAtMs,
      currentChunkOverlapMs: 0,
    };
    this.setState('recording');
    // Re-arm the meeting hard cap for the remaining time against the original
    // startedAt (same reasoning as resumeFromSleep — the cap is anchored to
    // the meeting's start, not reset by the pause).
    if (p.mode === 'meeting') {
      this.scheduleMeetingLimit(p.sessionId, MEETING_HARD_CAP_MS - (this.clock.now() - p.startedAt));
    }
    this.logger.info('session resumed after device loss', {
      sessionId: p.sessionId,
      resumeAtMs,
    });
    return p.sessionId;
  }

  /** Snapshot kept across pauseForDeviceLoss → resumeFromDeviceLoss so the
   *  session can continue with the same id, mode, and chunk index. */
  private pendingResume: {
    sessionId: string;
    mode: 'dictation' | 'meeting';
    behavior: ModeBehavior;
    startedAt: number;
    chunkIdx: number;
    reason: string;
  } | null = null;

  /** Subscribe to device-loss notifications (main wires the HUD to this). */
  onDeviceLost(cb: (e: { sessionId: string; mode: 'dictation' | 'meeting'; reason: string }) => void): void {
    this.emitter.on('device_lost', cb);
  }

  /**
   * Subscribe to chunk-persisted notifications. Emitted from `onChunkClosed`
   * AFTER `ChunkWriter.closeChunk` has finished writing the chunk row to the
   * DB. main.ts wires this to `TranscriptionUx.onChunkPersisted` — the only
   * signal that drains the HUD's processing state for VAD-skipped chunks
   * (those bypass UploadQueue entirely, so `chunk_completed` never fires).
   *
   * Sourcing the event from the orchestrator (which OWNS the closeChunk
   * promise) instead of from main.ts's audioLink subscriber eliminates a
   * race: main's audioLink listener registers first and would otherwise
   * call `getChunk` before the row exists, silently dropping the drain
   * signal and stranding the HUD on the spinner for the full
   * PROCESSING_WATCHDOG_MS (~30 s) on every VAD-skipped chunk.
   *
   * Returns an unsubscribe function so the bindings disposer can detach.
   */
  onChunkPersisted(cb: (e: { sessionId: string; chunkId: string }) => void): () => void {
    this.emitter.on('chunk_persisted', cb);
    return () => this.emitter.off('chunk_persisted', cb);
  }

  // ─── Message routing from audio-process ──────────────────────────────────

  /**
   * Public for tests; production code subscribes via the link in the
   * constructor. PCM frames go straight to ChunkWriter; chunk_closed kicks
   * off the persistence + rotation logic.
   */
  handleAudioMessage(msg: AudioToMain): void {
    switch (msg.type) {
      case 'pcm_frame':
        // ArrayBuffer arrives over the port; wrap as Buffer for fs writeSync.
        this.chunkWriter.appendPcm(msg.chunkId, Buffer.from(msg.pcm));
        return;
      case 'chunk_closed':
        this.onChunkClosed(msg.chunkId, msg.sumSquares, msg.sampleCount);
        return;
      case 'device_change':
        // The audio-process logs and starts its rebind path on this event;
        // we just record telemetry. The boundary marker is set on the
        // mic_rebound message (below) because device_change can fire many
        // times in a noisy disconnect, while mic_rebound is one-per-rebind.
        this.logger.info('audio device change', { kind: msg.kind, label: msg.label });
        return;
      case 'mic_rebound':
        // Mic was successfully restarted against the new system default.
        // Mark the NEXT chunk to be opened with device_boundary=true so the
        // transcription doesn't try to splice across the cutover.
        this.pendingDeviceBoundary = true;
        this.logger.info('mic rebound; next chunk will carry device_boundary');
        return;
      case 'capture_error':
        this.logger.error('capture error', { source: msg.source, message: msg.message });
        // 'device_disappeared' is the native AUHAL signal for "pinned input
        // device is gone" (BT off, USB unplug, etc.). Route to the pause
        // path so the HUD can prompt the user to pick a replacement and
        // resume — see Phase 6b in the BT-replan plan.
        if (msg.source === 'mic' && msg.message === 'device_disappeared') {
          this.pauseForDeviceLoss(msg.message);
        }
        // Other capture errors: don't auto-stop; a transient mic disconnect
        // can recover via device_change. Stop only on user action or hard
        // FSM failure.
        return;
      case 'ready':
        return;
      case 'amplitude_sample':
        // Passed through by main.ts directly to the HUD via a push channel;
        // the orchestrator doesn't need it for FSM state.
        return;
      case 'rotation_due':
        // Audio-clock-driven chunk rotation: the audio-process tells us the
        // current chunk has accumulated CHUNK_NEW_AUDIO_MS of new audio (not
        // counting overlap prepend). We respond with the standard
        // close + open dance. Replaces the old wall-clock setInterval, which
        // produced 29/31/28 s chunks under scheduler jitter or BT gaps.
        if (this.active?.behavior.enableChunkRotation) this.tickRotation();
        return;
    }
  }

  // ─── Internal ────────────────────────────────────────────────────────────

  /** Create the session row, kick off the audio-process, open chunk 0. */
  private startSession(
    mode: 'dictation' | 'meeting',
    behavior: ModeBehavior,
    title: string | null,
  ): string {
    if (this.stateInternal !== 'idle' || this.active) {
      throw new Error(`cannot start ${mode}: orchestrator state is ${this.stateInternal}`);
    }
    this.setState('starting');

    const sessionId = randomUUID();
    const startedAt = this.clock.now();
    this.store.createSession({
      id: sessionId,
      mode,
      started_at: startedAt,
      title,
    });

    const micDeviceId = this.getMicDeviceId?.() ?? null;
    this.link.send({
      type: 'start_session',
      sessionId,
      mode,
      enableSystemAudio: behavior.enableSystemAudio,
      sampleRate: 16_000,
      ...(micDeviceId ? { micDeviceId } : {}),
    });

    const chunkId = randomUUID();
    const chunkStartMs = 0;
    this.chunkWriter.beginChunk({
      chunkId,
      sessionId,
      idx: 0,
      source: mode === 'dictation' ? 'mic' : 'mixed',
      startMs: chunkStartMs,
      overlapPrefixMs: 0,
      deviceBoundary: false,
      sleepBoundary: false,
    });
    this.link.send({
      type: 'open_chunk',
      chunkId,
      startMs: chunkStartMs,
      overlapPrefixMs: 0,
      // Only rotating modes get a target; dictation omits it (no rotation),
      // so the audio-process never fires a rotation we'd ignore anyway.
      ...(behavior.enableChunkRotation
        ? { newAudioTargetMs: behavior.chunkRotationIntervalMs(0) }
        : {}),
    });

    this.active = {
      sessionId,
      mode,
      behavior,
      startedAt,
      chunkIdx: 0,
      currentChunkId: chunkId,
      currentChunkStartMs: chunkStartMs,
      currentChunkOverlapMs: 0,
    };
    this.setState('recording');
    this.logger.info('session started', { sessionId, mode });

    // Dictation hard cap: schedule a wall-clock timer. On fire we emit
    // `dictation_limit_reached` (HUD picks it up) and call stop() with a
    // distinct reason. Meeting mode doesn't get a cap — meetings are
    // expected to run for arbitrarily long durations.
    if (mode === 'dictation') this.scheduleDictationLimit(sessionId);
    // Meeting 15-hour hard cap. Armed for the full cap from start; re-armed
    // for the remaining time on a sleep/device-loss resume (see those paths).
    if (mode === 'meeting') this.scheduleMeetingLimit(sessionId, MEETING_HARD_CAP_MS);
    return sessionId;
  }

  /**
   * Schedule the dictation 5-min cap. Stores the handle so it can be
   * cleared on any other stop path before firing. Always called only from
   * `startSession` with mode='dictation' — safe to assume `this.active`
   * matches `sessionId` at fire time IFF the session hasn't been stopped
   * by something else (we recheck because a cancel between schedule and
   * fire is a race we have to tolerate).
   */
  private scheduleDictationLimit(sessionId: string): void {
    this.clearDictationLimit();
    this.dictationLimitTimer = setTimeout(() => {
      this.dictationLimitTimer = null;
      if (!this.active || this.active.sessionId !== sessionId) return;
      this.logger.info('dictation limit reached', { sessionId });
      this.emitter.emit('dictation_limit_reached', { sessionId });
      this.stop('dictation_limit');
    }, DICTATION_HARD_CAP_MS);
  }

  /** Cancel the dictation cap timer (idempotent). Called from every stop path. */
  private clearDictationLimit(): void {
    if (this.dictationLimitTimer !== null) {
      clearTimeout(this.dictationLimitTimer);
      this.dictationLimitTimer = null;
    }
  }

  /** Subscribe to the dictation 5-min cap firing. main.ts wires this to TranscriptionUx. */
  onDictationLimitReached(cb: (e: { sessionId: string }) => void): void {
    this.emitter.on('dictation_limit_reached', cb);
  }

  /**
   * Schedule the meeting 15-hour cap. `delayMs` lets a sleep/device-loss
   * resume re-arm for the REMAINING time rather than a fresh 15 h — that's
   * what keeps the cap anchored to the original `startedAt`. A non-positive
   * delay (the session already outlived the cap while paused) fires on the
   * next tick. On fire we recheck `this.active` matches `sessionId` (a pause
   * or user stop between schedule and fire is a tolerated race) before
   * emitting + stopping.
   */
  private scheduleMeetingLimit(sessionId: string, delayMs: number): void {
    this.clearMeetingLimit();
    this.meetingLimitTimer = setTimeout(() => {
      this.meetingLimitTimer = null;
      if (!this.active || this.active.sessionId !== sessionId) return;
      this.logger.info('meeting limit reached', { sessionId });
      this.emitter.emit('meeting_limit_reached', { sessionId });
      this.stop('meeting_limit');
    }, Math.max(0, delayMs));
  }

  /** Cancel the meeting cap timer (idempotent). Called from every pause/stop path. */
  private clearMeetingLimit(): void {
    if (this.meetingLimitTimer !== null) {
      clearTimeout(this.meetingLimitTimer);
      this.meetingLimitTimer = null;
    }
  }

  /** Subscribe to the meeting 15-hour cap firing. main.ts wires this to TranscriptionUx. */
  onMeetingLimitReached(cb: (e: { sessionId: string }) => void): void {
    this.emitter.on('meeting_limit_reached', cb);
  }

  /**
   * Close the current chunk and open the next one. Public for tests; production
   * triggers it from the `rotation_due` message emitted by the audio-process
   * once a chunk has accumulated `chunkRotationIntervalMs()` of new audio.
   */
  tickRotation(): void {
    if (!this.active || this.stateInternal !== 'recording') return;
    const a = this.active;
    const elapsed = this.clock.now() - a.startedAt;
    if (a.behavior.shouldForceStop(elapsed, { sessionStartedAt: a.startedAt, chunkIdx: a.chunkIdx })) {
      this.stop('force_cap');
      return;
    }

    // True end of NEW audio for the current chunk:
    //   startMs of chunk + overlap that was prepended at its open + the
    //   chunkRotationIntervalMs(currentChunkIdx) worth of fresh content the
    //   audio-process accumulated before emitting `rotation_due`. The interval
    //   is index-aware (meeting: 15 s for chunk 0, 60 s after) so this MUST use
    //   the CURRENT chunk's index, not the next one. The previous version
    //   omitted `currentChunkOverlapMs`, which drifted every chunk after the
    //   first two seconds earlier than the timeline displayed in the HUD.
    const endMs =
      a.currentChunkStartMs +
      a.currentChunkOverlapMs +
      a.behavior.chunkRotationIntervalMs(a.chunkIdx);
    this.link.send({ type: 'close_chunk', chunkId: a.currentChunkId, endMs });
    // audio-process replies with chunk_closed; we open the next chunk eagerly
    // here so the open_chunk message arrives in order. The 2 s overlap is
    // populated by the audio-process's rolling tail when overlapPrefixMs > 0.

    const nextIdx = a.chunkIdx + 1;
    const overlap = a.behavior.nextChunkOverlapMs(nextIdx);
    const nextStartMs = endMs - overlap;
    const nextChunkId = randomUUID();

    this.chunkWriter.beginChunk({
      chunkId: nextChunkId,
      sessionId: a.sessionId,
      idx: nextIdx,
      source: a.mode === 'dictation' ? 'mic' : 'mixed',
      startMs: nextStartMs,
      overlapPrefixMs: overlap,
      deviceBoundary: this.pendingDeviceBoundary,
      sleepBoundary: false,
    });
    this.pendingDeviceBoundary = false;
    this.link.send({
      type: 'open_chunk',
      chunkId: nextChunkId,
      startMs: nextStartMs,
      overlapPrefixMs: overlap,
      // Target for the chunk we're opening — index-aware so the audio-process
      // fires `rotation_due` after exactly this chunk's worth of new audio.
      // Only set on rotating modes (tickRotation only runs when
      // enableChunkRotation, but stay explicit for safety).
      ...(a.behavior.enableChunkRotation
        ? { newAudioTargetMs: a.behavior.chunkRotationIntervalMs(nextIdx) }
        : {}),
    });

    a.chunkIdx = nextIdx;
    a.currentChunkId = nextChunkId;
    a.currentChunkStartMs = nextStartMs;
    a.currentChunkOverlapMs = overlap;
  }

  /**
   * Forward to ChunkWriter, which knows per-chunk metadata (start_ms etc.)
   * from `beginChunk` and derives `end_ms` from the audio-process's
   * authoritative sampleCount. This intentionally does NOT check `this.active`:
   * a chunk_closed can legitimately arrive after stop() (the audio-process
   * drains its mixer before tearing down), and we still want to finalize.
   *
   * Fire-and-forget: closeChunk is async because it spawns ffmpeg to encode
   * the chunk's `.pcm` → `.webm`. We don't block the audio-message dispatch
   * loop on the encode; failures inside closeChunk leave the `.pcm` for
   * RecoveryService to pick up on next launch (same path as a crash).
   */
  private onChunkClosed(chunkId: string, sumSquares: number, sampleCount: number): void {
    const p = this.chunkWriter
      .closeChunk({ chunkId, sumSquares, sampleCount })
      .then(() => {
        // Read the freshly-written row to recover the sessionId for the
        // listener. Skip silently if the row is missing — that's the
        // phantom-cancel race (cancelPhantom aborted the row locally
        // before the audio-process's chunk_closed reply landed).
        const row = this.store.getChunk(chunkId);
        if (row) {
          this.emitter.emit('chunk_persisted', { sessionId: row.session_id, chunkId });
        } else {
          this.logger.debug('chunk_persisted skipped: row missing', { chunkId });
        }
      })
      .catch((err) => {
        this.logger.error('chunkWriter.closeChunk threw', {
          chunkId,
          message: err instanceof Error ? err.message : String(err),
        });
      });
    this.pendingCloses.add(p);
    p.finally(() => this.pendingCloses.delete(p)).catch(() => {});
  }

  /**
   * Resolve when every in-flight `closeChunk` (encode + DB persist) has
   * settled. Called from app shutdown so we never tear down while ffmpeg
   * is mid-encode (would leave a half-written `.webm`). Also used by tests
   * to observe post-encode state without polling.
   */
  async drainPendingChunkCloses(): Promise<void> {
    while (this.pendingCloses.size > 0) {
      await Promise.allSettled([...this.pendingCloses]);
    }
  }
}

/**
 * MeetingAutoStopController — auto-stop a detection-initiated meeting once the
 * EXTERNAL app that triggered it releases the mic.
 *
 * Why this can't reuse the mic-activity `stopped` event:
 *   MeetingDetectionService is driven by `kAudioDevicePropertyDeviceIsRunning
 *   Somewhere` — a DEVICE-level boolean with no process attribution. The moment
 *   the user clicks "Capture Notes", TwinMind's own audio-process opens the mic,
 *   so that flag stays `true` until TwinMind itself stops. It can never tell us
 *   "Zoom ended but we're still recording." This is the multi-stream problem:
 *   when several processes hold the mic, one of them releasing it is invisible
 *   at the device level.
 *
 * What we do instead:
 *   Poll the PROCESS-level capture list (`listCaptureSources`, backed by macOS
 *   14.2+ Core Audio process objects) and watch the SPECIFIC detected app. When
 *   that app — matched by bundle id (primary) / pid (secondary) — has been
 *   absent from the list for a continuous grace window, stop the meeting.
 *
 * Safety guards (each maps to an edge case from the design):
 *   - Present-confirmation: we only ever stop on an observed present → absent
 *     transition. We never stop on "absent from the start", so an unreliable /
 *     ungranted / unsupported enumeration (which returns `null`) can never cause
 *     a false stop. If `listCaptureSources` returns `null` at arm time, or the
 *     source is never seen present within `confirmWindowMs`, we disarm.
 *   - Debounce: the source must be continuously absent for `absenceGraceMs` to
 *     absorb mute/unmute, AirPods↔Mac route switches, and audio-session
 *     restarts that briefly drop the app's input stream.
 *   - Single-source scope: we track only the detected app, so other streams
 *     starting/stopping (Music, a second meeting app) never trigger a stop.
 *   - Session-bound lifecycle: `notifyActiveSession` pauses polling when the
 *     session pauses (sleep / device loss → sessionId null) and resumes it when
 *     the SAME session returns; a different session clears the target.
 *
 * Pure logic lives in `tick()` (driven by an injected `Clock`); production wires
 * a `setInterval` via `pollIntervalMs`. Tests pass `pollIntervalMs: 0` and call
 * `tick()` by hand with a `FakeClock`, so no real timers are involved.
 */

import type { MicCaptureSource } from '@platform/IMicActivityMonitor';
import type { Clock } from '@core/util/Clock';
import { type Logger, noopLogger } from '@core/observability/Logger';

/** The external meeting app to watch, captured at detection time. */
export interface AutoStopTarget {
  readonly sessionId: string;
  /** Bundle id of the detected app, e.g. 'us.zoom.xos'. Required to arm. */
  readonly bundleId: string;
  /** Best-effort pid of the detected app; secondary match signal. */
  readonly pid: number | null;
}

export interface MeetingAutoStopControllerDeps {
  /**
   * Snapshot of every process currently capturing the mic, or `null` when the
   * list can't be determined (unsupported OS / not granted / query failed).
   * `[]` means "supported, nobody capturing".
   */
  readonly listCaptureSources: () => MicCaptureSource[] | null;
  /** Called once, when the detected app has gone for good. Should stop `sessionId`. */
  readonly onMeetingEnded: (sessionId: string) => void;
  readonly clock: Clock;
  readonly logger?: Logger;
  /** Poll cadence. `0`/undefined → no internal timer (tests drive `tick()`). */
  readonly pollIntervalMs?: number;
  /** Continuous-absence window before stopping. Default 9 s. */
  readonly absenceGraceMs?: number;
  /** Max time to observe the source present before giving up + disarming. Default 20 s. */
  readonly confirmWindowMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 3_000;
// Continuous-absence debounce before stopping. 5 s absorbs a typical mic blip
// (AirPods↔Mac route switch ~1–3 s) while keeping the auto-stop responsive.
// With the 3 s poll, the effective stop latency after a call ends is ~6–9 s
// (absence is registered on one poll, then fires on the first poll ≥ 5 s later).
const DEFAULT_ABSENCE_GRACE_MS = 5_000;
const DEFAULT_CONFIRM_WINDOW_MS = 20_000;

export class MeetingAutoStopController {
  private readonly logger: Logger;
  private readonly pollIntervalMs: number;
  private readonly absenceGraceMs: number;
  private readonly confirmWindowMs: number;

  /** The app we're watching; sticky across a sleep/device-loss pause so the
   *  same session can re-arm on resume. Null = nothing to watch. */
  private target: AutoStopTarget | null = null;
  /** Whether the polling timer is live (false while paused between pause/resume). */
  private polling = false;
  /** Set true once we've observed the target capturing — gates any stop. */
  private confirmedPresent = false;
  /** clock.now() when we armed/last-resumed; bounds the confirm window. */
  private watchStartedAt = 0;
  /** clock.now() at which the target first went absent after being present; null = present. */
  private absentSince: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: MeetingAutoStopControllerDeps) {
    this.logger = deps.logger ?? noopLogger;
    this.pollIntervalMs = deps.pollIntervalMs ?? 0;
    this.absenceGraceMs = deps.absenceGraceMs ?? DEFAULT_ABSENCE_GRACE_MS;
    this.confirmWindowMs = deps.confirmWindowMs ?? DEFAULT_CONFIRM_WINDOW_MS;
  }

  /**
   * Begin watching `target`. No-op (with a log) when there's no bundle id to
   * match or the capture list can't be determined on this machine — in both
   * cases auto-stop is impossible to do safely, so the meeting runs as usual.
   */
  arm(target: AutoStopTarget): void {
    if (!target.bundleId) {
      this.logger.info('auto-stop not armed: detected source has no bundle id', {
        sessionId: target.sessionId,
      });
      return;
    }
    // Capability probe: if we can't even read the capture list, don't arm —
    // otherwise the present-confirmation could never succeed and we'd just spin.
    if (this.deps.listCaptureSources() === null) {
      this.logger.info('auto-stop not armed: capture-source list unavailable', {
        sessionId: target.sessionId,
        bundleId: target.bundleId,
      });
      return;
    }
    this.target = target;
    this.beginWatch();
    this.logger.info('auto-stop armed', {
      sessionId: target.sessionId,
      bundleId: target.bundleId,
    });
  }

  /**
   * Tell the controller which session is active right now (from the
   * orchestrator's state_changed). Drives pause/resume/clear:
   *   - same id as the target → ensure polling (covers sleep/device-loss resume)
   *   - null (paused/stopped)  → pause polling, keep the target for a resume
   *   - a different non-null id → a different recording took over; clear target
   */
  notifyActiveSession(sessionId: string | null): void {
    if (!this.target) return;
    if (sessionId === this.target.sessionId) {
      if (!this.polling) {
        this.logger.info('auto-stop resumed with session', { sessionId });
        this.beginWatch();
      }
      return;
    }
    if (sessionId === null) {
      // Session paused (sleep / device loss) or stopped. Stop polling but keep
      // the target so a resume of the SAME id re-arms. If it was a real stop,
      // the target simply lingers, inert, until the next arm()/dispose().
      this.pausePolling();
      return;
    }
    // A different session is now active → our target is stale.
    this.clearTarget();
  }

  /** Fully tear down (timer + target). Called on bindings detach / sign-out. */
  dispose(): void {
    this.clearTarget();
  }

  /**
   * One poll step. Public so tests can drive it deterministically; production
   * calls it from the internal timer. Reads the capture list and applies the
   * confirm → absence-debounce → stop state machine.
   */
  tick(): void {
    const target = this.target;
    if (!target || !this.polling) return;

    const sources = this.deps.listCaptureSources();
    // `null` = can't determine this round (transient query failure / API gap).
    // Treat as "no information": don't advance the absence clock, don't reset
    // confirmation. Just wait for the next tick.
    if (sources === null) return;

    const now = this.deps.clock.now();
    const present = sources.some((s) => this.matches(target, s));

    if (!this.confirmedPresent) {
      if (present) {
        this.confirmedPresent = true;
        this.absentSince = null;
        this.logger.info('auto-stop: detected source confirmed present', {
          sessionId: target.sessionId,
          bundleId: target.bundleId,
        });
      } else if (now - this.watchStartedAt >= this.confirmWindowMs) {
        // Never saw the source — it may have ended before we started watching,
        // or enumeration is unreliable here. Give up rather than spin forever.
        this.logger.info('auto-stop: source never confirmed present; disarming', {
          sessionId: target.sessionId,
          bundleId: target.bundleId,
        });
        this.clearTarget();
      }
      return;
    }

    // Confirmed-present phase: watch for a sustained absence.
    if (present) {
      this.absentSince = null;
      return;
    }
    if (this.absentSince === null) {
      this.absentSince = now;
      return;
    }
    if (now - this.absentSince >= this.absenceGraceMs) {
      const sessionId = target.sessionId;
      this.logger.info('auto-stop: detected source gone; stopping meeting', {
        sessionId,
        bundleId: target.bundleId,
        absentForMs: now - this.absentSince,
      });
      // Clear BEFORE the callback so the resulting state_changed (sessionId →
      // null) can't bounce back through notifyActiveSession into a re-arm.
      this.clearTarget();
      this.deps.onMeetingEnded(sessionId);
    }
  }

  // ─── internal ──────────────────────────────────────────────────────────────

  /** Match the detected target against a live capture source. */
  private matches(target: AutoStopTarget, source: MicCaptureSource): boolean {
    if (source.bundleId !== null && source.bundleId === target.bundleId) return true;
    if (target.pid !== null && source.pid !== null && source.pid === target.pid) return true;
    return false;
  }

  /** Start (or restart) the present-confirmation + absence watch and the timer. */
  private beginWatch(): void {
    this.confirmedPresent = false;
    this.absentSince = null;
    this.watchStartedAt = this.deps.clock.now();
    this.polling = true;
    if (this.pollIntervalMs > 0 && this.timer === null) {
      this.timer = setInterval(() => this.tick(), this.pollIntervalMs);
      // Don't let the poll timer keep the process alive on its own.
      this.timer.unref?.();
    }
  }

  /** Stop the timer but keep `target` (resume-able). */
  private pausePolling(): void {
    this.polling = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Stop the timer and forget the target entirely. */
  private clearTarget(): void {
    this.pausePolling();
    this.target = null;
    this.confirmedPresent = false;
    this.absentSince = null;
  }
}

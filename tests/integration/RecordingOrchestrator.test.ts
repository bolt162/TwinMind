import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MIGRATIONS } from '@core/storage/migrations';
import { prepareDatabase } from '@core/storage/Migrator';
import { JobStore } from '@core/storage/JobStore';
import { FakeClock } from '@core/util/Clock';
import { ChunkWriter } from '@core/audio/ChunkWriter';
import { WebmEncoder } from '@core/audio/WebmEncoder';
import { InMemoryAudioLink } from '@core/audio/AudioProcessLink';
import { RecordingOrchestrator } from '@core/audio/RecordingOrchestrator';
import { MEETING_HARD_CAP_MS } from '@core/audio/modes/MeetingModeBehavior';
import type { AudioToMain, MainToAudio } from '@audio-process/protocol';

interface Harness {
  dir: string;
  clock: FakeClock;
  store: JobStore;
  link: InMemoryAudioLink;
  orchestrator: RecordingOrchestrator;
  writer: ChunkWriter;
}

/**
 * Test-only encoder that mimics WebmEncoder's shape without spawning ffmpeg.
 * Reads the .pcm file, writes a stub `.webm` containing the EBML magic
 * header (so downstream "is this a webm?" checks pass) plus the raw PCM
 * payload as a marker. Keeps tests fast and deterministic.
 */
class FakeEncoder {
  async encode(pcmPath: string, webmPath: string): Promise<{ bytes: number }> {
    const pcm = fs.readFileSync(pcmPath);
    const ebml = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
    const out = Buffer.concat([ebml, pcm]);
    fs.writeFileSync(webmPath, out);
    return { bytes: out.length };
  }
}

function setup(vadDbfs = -50, encoder: Pick<WebmEncoder, 'encode'> = new FakeEncoder()): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twinmind-orch-'));
  const db = new Database(':memory:');
  prepareDatabase(db, MIGRATIONS);
  const clock = new FakeClock(1_700_000_000_000);
  const store = new JobStore(db, clock);
  const writer = new ChunkWriter(
    store,
    clock,
    dir,
    { silenceThresholdDbfs: vadDbfs },
    encoder,
  );
  const link = new InMemoryAudioLink();
  const orchestrator = new RecordingOrchestrator({
    store,
    chunkWriter: writer,
    link,
    clock,
  });
  return { dir, clock, store, link, orchestrator, writer };
}

function teardown(h: Harness) {
  fs.rmSync(h.dir, { recursive: true, force: true });
}

/** Build a fake PcmFrame ArrayBuffer for a given amplitude. */
function makePcm(amplitude: number, samples = 1_600): ArrayBuffer {
  const arr = new Int16Array(samples);
  for (let i = 0; i < samples; i++) arr[i] = i % 2 === 0 ? amplitude : -amplitude;
  return arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength) as ArrayBuffer;
}

/** Simulate audio-process sending one closed chunk worth of voiced data. */
function pretendAudioProcessSendsVoicedChunk(
  link: InMemoryAudioLink,
  chunkId: string,
  numFrames = 10,
  amplitude = 3_277,
): { sumSquares: number; sampleCount: number; bytes: number } {
  let sumSquares = 0;
  let sampleCount = 0;
  let bytes = 0;
  for (let i = 0; i < numFrames; i++) {
    const ab = makePcm(amplitude);
    const arr = new Int16Array(ab);
    for (const s of arr) sumSquares += s * s;
    sampleCount += arr.length;
    bytes += ab.byteLength;
    link.deliverFromAudio({
      type: 'pcm_frame',
      chunkId,
      pcm: ab,
      capturedAtMonoNs: String(i * 100_000_000),
      frameStartMs: i * 100,
    } as AudioToMain);
  }
  return { sumSquares, sampleCount, bytes };
}

describe('RecordingOrchestrator — dictation happy path', () => {
  let h: Harness;
  beforeEach(() => (h = setup()));
  afterEach(() => teardown(h));

  it('startDictation → audio-process gets start_session + open_chunk, session row exists', () => {
    const sessionId = h.orchestrator.startDictation();
    const sent = h.link.outbound as MainToAudio[];
    expect(sent[0]?.type).toBe('start_session');
    expect((sent[0] as { mode: string }).mode).toBe('dictation');
    expect(sent[1]?.type).toBe('open_chunk');
    expect(h.store.getSession(sessionId)?.status).toBe('active');
    expect(h.orchestrator.state).toBe('recording');
  });

  it('stop persists the chunk as captured and ends the session', async () => {
    const sessionId = h.orchestrator.startDictation();
    const openMsg = h.link.outbound.find((m) => m.type === 'open_chunk') as
      | { chunkId: string }
      | undefined;
    expect(openMsg).toBeDefined();
    const chunkId = openMsg!.chunkId;

    const { sumSquares, sampleCount } = pretendAudioProcessSendsVoicedChunk(h.link, chunkId);
    // Advance the fake clock past the phantom-hold threshold (500 ms) so
    // stop() takes the real persist-chunk path instead of cancelPhantom —
    // without this the session+chunk are deleted as if the user released
    // the hotkey instantly, and the chunk count assertion below fails with
    // an empty list. 1000 ms cleanly clears the 500 ms threshold.
    h.clock.advance(1000);
    h.orchestrator.stop();
    // audio-process responds with chunk_closed after close_chunk; deliver it.
    h.link.deliverFromAudio({ type: 'chunk_closed', chunkId, bytesWritten: 0, sumSquares, sampleCount });
    // closeChunk is async (encodes pcm → webm); wait for it to settle.
    await h.orchestrator.drainPendingChunkCloses();

    const chunks = h.store.listChunksForSession(sessionId);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.state).toBe('captured');
    expect(chunks[0]!.file_path.endsWith('.webm')).toBe(true);
    expect(h.store.getSession(sessionId)!.status).toBe('ended');
  });
});

describe('RecordingOrchestrator — meeting chunk rotation', () => {
  let h: Harness;
  beforeEach(() => (h = setup()));
  afterEach(() => teardown(h));

  it('first rotation closes the 15s chunk 0 and opens chunk 1 (60s target, 2s overlap)', () => {
    h.orchestrator.startMeeting({ title: 'standup' });
    // The chunk-0 open_chunk carries the 15s first-chunk target.
    const open0 = h.link.outbound.find((m) => m.type === 'open_chunk') as
      | { newAudioTargetMs?: number }
      | undefined;
    expect(open0!.newAudioTargetMs).toBe(15_000);

    const beforeRotate = h.link.outbound.length;
    h.orchestrator.tickRotation();

    const since = h.link.outbound.slice(beforeRotate) as MainToAudio[];
    const close = since.find((m) => m.type === 'close_chunk') as
      | { chunkId: string; endMs: number }
      | undefined;
    const open = since.find((m) => m.type === 'open_chunk') as
      | { chunkId: string; startMs: number; overlapPrefixMs: number; newAudioTargetMs?: number }
      | undefined;
    expect(close).toBeDefined();
    expect(open).toBeDefined();
    expect(open!.overlapPrefixMs).toBe(2_000);
    // Chunk 0 is the short 15s first chunk.
    expect(close!.endMs).toBe(15_000);
    // chunk 1 starts 2s before chunk 0 ended (overlap-prefix).
    expect(open!.startMs).toBe(13_000);
    // chunk 1 onward uses the steady 60s target.
    expect(open!.newAudioTargetMs).toBe(60_000);
  });

  it('steady-state rotation: chunk 1 is 60s, chunk 2 opens at 73s with a 60s target', () => {
    h.orchestrator.startMeeting();
    // Rotate twice: idx 0 (15s) → idx 1 (60s) → idx 2.
    h.orchestrator.tickRotation();
    const beforeSecond = h.link.outbound.length;
    h.orchestrator.tickRotation();

    const since = h.link.outbound.slice(beforeSecond) as MainToAudio[];
    const close = since.find((m) => m.type === 'close_chunk') as
      | { endMs: number }
      | undefined;
    const open = since.find((m) => m.type === 'open_chunk') as
      | { startMs: number; overlapPrefixMs: number; newAudioTargetMs?: number }
      | undefined;
    // chunk 1 spans 13s start + 2s overlap + 60s new audio → ends at 75s.
    expect(close!.endMs).toBe(75_000);
    // chunk 2 starts 2s before that (overlap-prefix), with the 60s target.
    expect(open!.startMs).toBe(73_000);
    expect(open!.overlapPrefixMs).toBe(2_000);
    expect(open!.newAudioTargetMs).toBe(60_000);
  });

  it('chunk_closed for a voiced chunk persists state=captured', async () => {
    const sessionId = h.orchestrator.startMeeting();
    const openMsg = h.link.outbound.find((m) => m.type === 'open_chunk') as
      | { chunkId: string }
      | undefined;
    const chunkId = openMsg!.chunkId;

    const { sumSquares, sampleCount } = pretendAudioProcessSendsVoicedChunk(h.link, chunkId);
    h.orchestrator.tickRotation();
    h.link.deliverFromAudio({ type: 'chunk_closed', chunkId, bytesWritten: 0, sumSquares, sampleCount });
    await h.orchestrator.drainPendingChunkCloses();

    const chunks = h.store.listChunksForSession(sessionId);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.state).toBe('captured');
    expect(chunks[0]!.source).toBe('mixed');
    expect(chunks[0]!.file_path.endsWith('.webm')).toBe(true);
  });

  it('silent chunk takes the VAD-skip path → state=completed with empty transcript', async () => {
    const sessionId = h.orchestrator.startMeeting();
    const openMsg = h.link.outbound.find((m) => m.type === 'open_chunk') as
      | { chunkId: string }
      | undefined;
    const chunkId = openMsg!.chunkId;

    // Push frames of silence so the PCM has bytes; then deliver chunk_closed
    // with sumSquares=0 to force VAD-skip.
    for (let i = 0; i < 5; i++) {
      h.link.deliverFromAudio({
        type: 'pcm_frame',
        chunkId,
        pcm: new ArrayBuffer(3_200),
        capturedAtMonoNs: '0',
        frameStartMs: i * 100,
      });
    }
    h.orchestrator.tickRotation();
    h.link.deliverFromAudio({
      type: 'chunk_closed',
      chunkId,
      bytesWritten: 5 * 3_200,
      sumSquares: 0,
      sampleCount: 5 * 1_600,
    });
    await h.orchestrator.drainPendingChunkCloses();

    const chunks = h.store.listChunksForSession(sessionId);
    expect(chunks[0]!.state).toBe('completed');
    const t = h.store.getTranscript(chunks[0]!.id)!;
    expect(t.provider).toBe('local_vad');
    expect(t.text).toBe('');
    // PCM was deleted on the VAD-skip path; no .webm written.
    expect(fs.existsSync(chunks[0]!.file_path)).toBe(false);
  });

  it('produces a WebM file (EBML magic header) for captured chunks', async () => {
    h.orchestrator.startMeeting();
    const openMsg = h.link.outbound.find((m) => m.type === 'open_chunk') as
      | { chunkId: string }
      | undefined;
    const chunkId = openMsg!.chunkId;

    const { sumSquares, sampleCount } = pretendAudioProcessSendsVoicedChunk(
      h.link,
      chunkId,
      5,
    );
    h.orchestrator.tickRotation();
    h.link.deliverFromAudio({ type: 'chunk_closed', chunkId, bytesWritten: 0, sumSquares, sampleCount });
    await h.orchestrator.drainPendingChunkCloses();

    const chunkRow = h.store.listChunksForSession(h.orchestrator.currentSessionId!)[0]!;
    expect(chunkRow.file_path.endsWith('.webm')).toBe(true);
    const file = fs.readFileSync(chunkRow.file_path);
    // EBML magic — present in any WebM/Matroska container (real or our fake encoder).
    expect(file[0]).toBe(0x1a);
    expect(file[1]).toBe(0x45);
    expect(file[2]).toBe(0xdf);
    expect(file[3]).toBe(0xa3);
    expect(chunkRow.bytes).toBe(file.length);
    // PCM intermediate has been unlinked.
    expect(fs.existsSync(chunkRow.file_path.replace(/\.webm$/, '.pcm'))).toBe(false);
  });
});

describe('RecordingOrchestrator — refuses re-entrant start', () => {
  let h: Harness;
  beforeEach(() => (h = setup()));
  afterEach(() => teardown(h));

  it('throws if a session is already active', () => {
    h.orchestrator.startMeeting();
    expect(() => h.orchestrator.startMeeting()).toThrow();
    expect(() => h.orchestrator.startDictation()).toThrow();
  });
});

describe('RecordingOrchestrator — sleep pause/resume', () => {
  let h: Harness;
  beforeEach(() => (h = setup()));
  afterEach(() => teardown(h));

  /** Start a meeting, feed it one voiced chunk, pause for sleep, and persist
   *  the closed chunk so getMaxChunkEndMsForSession has a real anchor. */
  async function startAndPause(): Promise<{ sessionId: string; endMs: number }> {
    const sessionId = h.orchestrator.startMeeting();
    const open0 = h.link.outbound.find((m) => m.type === 'open_chunk') as { chunkId: string };
    const { sumSquares, sampleCount } = pretendAudioProcessSendsVoicedChunk(h.link, open0.chunkId);
    h.clock.advance(10_000);
    expect(h.orchestrator.pauseForSleep()).toBe(sessionId);
    h.link.deliverFromAudio({
      type: 'chunk_closed',
      chunkId: open0.chunkId,
      bytesWritten: 0,
      sumSquares,
      sampleCount,
    });
    await h.orchestrator.drainPendingChunkCloses();
    const endMs = h.store.getMaxChunkEndMsForSession(sessionId);
    expect(endMs).toBeGreaterThan(0);
    return { sessionId, endMs };
  }

  it('pauseForSleep marks paused_by_sleep + stamps paused_at + stashes a snapshot', async () => {
    const { sessionId } = await startAndPause();
    const row = h.store.getSession(sessionId)!;
    expect(row.status).toBe('paused_by_sleep');
    expect(row.ended_at).toBeNull();
    expect(row.paused_at).toBe(h.clock.now());
    expect(h.orchestrator.peekSleepResume()).toEqual({ sessionId, mode: 'meeting' });
    expect(h.orchestrator.state).toBe('idle');
  });

  it('resumeFromSleep continues the SAME session, anchored to last chunk end, sleep_boundary=true', async () => {
    const { sessionId, endMs } = await startAndPause();

    expect(h.orchestrator.resolveSleepOnWake()).toEqual({
      decision: 'prompt',
      sessionId,
      remainingMs: expect.any(Number),
    });

    const before = h.link.outbound.length;
    expect(h.orchestrator.resumeFromSleep()).toBe(sessionId);
    const sent = h.link.outbound.slice(before) as MainToAudio[];

    // Same session continues — not a fresh one.
    expect(h.orchestrator.currentSessionId).toBe(sessionId);
    expect(h.orchestrator.state).toBe('recording');
    const row = h.store.getSession(sessionId)!;
    expect(row.status).toBe('active');
    expect(row.paused_at).toBeNull();

    // Audio clock is anchored to where capture actually stopped.
    const start = sent.find((m) => m.type === 'start_session') as {
      mode: string;
      audioClockStartMs: number;
    };
    expect(start.mode).toBe('meeting');
    expect(start.audioClockStartMs).toBe(endMs);
    const open1 = sent.find((m) => m.type === 'open_chunk') as { chunkId: string; startMs: number };
    expect(open1.startMs).toBe(endMs);

    // Close the resumed chunk and verify it carries the sleep boundary marker.
    const voiced = pretendAudioProcessSendsVoicedChunk(h.link, open1.chunkId);
    h.clock.advance(5_000);
    h.orchestrator.stop();
    h.link.deliverFromAudio({
      type: 'chunk_closed',
      chunkId: open1.chunkId,
      bytesWritten: 0,
      sumSquares: voiced.sumSquares,
      sampleCount: voiced.sampleCount,
    });
    await h.orchestrator.drainPendingChunkCloses();
    const resumedChunk = h.store.getChunk(open1.chunkId)!;
    expect(Boolean(resumedChunk.sleep_boundary)).toBe(true);
  });

  it('preserves the original mode — a paused dictation resumes as a dictation', () => {
    const sessionId = h.orchestrator.startDictation();
    h.clock.advance(1_000);
    h.orchestrator.pauseForSleep();
    expect(h.orchestrator.peekSleepResume()).toEqual({ sessionId, mode: 'dictation' });
    const before = h.link.outbound.length;
    h.orchestrator.resumeFromSleep();
    const start = h.link.outbound.slice(before).find((m) => m.type === 'start_session') as {
      mode: string;
    };
    expect(start.mode).toBe('dictation');
  });

  it('resolveSleepOnWake ends a stale paused session and returns expired (no prompt)', () => {
    const sessionId = h.orchestrator.startMeeting();
    h.orchestrator.pauseForSleep();
    h.clock.advance(31 * 60 * 1000); // past the 30-min window
    expect(h.orchestrator.resolveSleepOnWake()).toEqual({ decision: 'expired', sessionId });
    const row = h.store.getSession(sessionId)!;
    expect(row.status).toBe('ended');
    expect(row.end_reason).toBe('sleep_timeout');
    // Snapshot consumed → a late resume can't revive a dead session.
    expect(h.orchestrator.resumeFromSleep()).toBeNull();
  });

  it('endSleepPaused ends the paused session and clears the resume snapshot', () => {
    const sessionId = h.orchestrator.startMeeting();
    h.orchestrator.pauseForSleep();
    h.orchestrator.endSleepPaused(sessionId, 'sleep_declined');
    const row = h.store.getSession(sessionId)!;
    expect(row.status).toBe('ended');
    expect(row.end_reason).toBe('sleep_declined');
    expect(h.orchestrator.peekSleepResume()).toBeNull();
    expect(h.orchestrator.resumeFromSleep()).toBeNull();
  });

  it('a second suspend with nothing active preserves the first pause snapshot', () => {
    const sessionId = h.orchestrator.startMeeting();
    expect(h.orchestrator.pauseForSleep()).toBe(sessionId);
    expect(h.orchestrator.pauseForSleep()).toBeNull(); // nothing active now
    expect(h.orchestrator.peekSleepResume()).toEqual({ sessionId, mode: 'meeting' });
  });
});

describe('RecordingOrchestrator — meeting 15-hour hard cap', () => {
  let h: Harness;
  // The cap uses a real `setTimeout(15h)`; fake timers let us advance to it
  // deterministically. The FakeClock (clock.now()) is independent of vi's
  // timers — we advance it explicitly when a test needs wall-time to pass.
  beforeEach(() => {
    vi.useFakeTimers();
    h = setup();
  });
  afterEach(() => {
    teardown(h);
    vi.useRealTimers();
  });

  it('stops the meeting and emits meeting_limit_reached at the 15-hour cap', () => {
    const fired: string[] = [];
    h.orchestrator.onMeetingLimitReached((e) => fired.push(e.sessionId));
    const sessionId = h.orchestrator.startMeeting();
    expect(h.orchestrator.state).toBe('recording');

    // Just before the cap: nothing has fired yet.
    vi.advanceTimersByTime(MEETING_HARD_CAP_MS - 1);
    expect(fired).toEqual([]);
    expect(h.orchestrator.state).toBe('recording');

    // Crossing the cap: event fires and the session is stopped + ended.
    vi.advanceTimersByTime(1);
    expect(fired).toEqual([sessionId]);
    expect(h.orchestrator.state).toBe('idle');
    const row = h.store.getSession(sessionId)!;
    expect(row.status).toBe('ended');
    expect(row.end_reason).toBe('meeting_limit');
  });

  it('does not arm the meeting cap for dictation sessions', () => {
    const fired: string[] = [];
    h.orchestrator.onMeetingLimitReached((e) => fired.push(e.sessionId));
    h.orchestrator.startDictation();
    // Advancing well past the meeting cap never fires it for a dictation (the
    // dictation has its own shorter cap, which is a separate event).
    vi.advanceTimersByTime(MEETING_HARD_CAP_MS + 60_000);
    expect(fired).toEqual([]);
  });

  it('re-arms across a sleep pause/resume, anchored to the original start', () => {
    const fired: string[] = [];
    h.orchestrator.onMeetingLimitReached((e) => fired.push(e.sessionId));
    const sessionId = h.orchestrator.startMeeting();

    // 10 hours of wall-time elapse, then the session is paused by sleep — the
    // pending cap timer is cancelled while paused.
    const TEN_HOURS = 10 * 60 * 60 * 1000;
    h.clock.advance(TEN_HOURS);
    vi.advanceTimersByTime(TEN_HOURS);
    expect(h.orchestrator.pauseForSleep()).toBe(sessionId);

    // Resume continues the same session; the cap re-arms for the REMAINING
    // 5 hours (15h − 10h elapsed), still anchored to the original start.
    expect(h.orchestrator.resumeFromSleep()).toBe(sessionId);
    const remaining = MEETING_HARD_CAP_MS - TEN_HOURS;

    // Just shy of the original 15h mark: still recording.
    vi.advanceTimersByTime(remaining - 1);
    expect(fired).toEqual([]);
    expect(h.orchestrator.state).toBe('recording');

    // At the original 15h mark: the cap fires and stops the session.
    vi.advanceTimersByTime(1);
    expect(fired).toEqual([sessionId]);
    expect(h.orchestrator.state).toBe('idle');
    expect(h.store.getSession(sessionId)!.end_reason).toBe('meeting_limit');
  });
});

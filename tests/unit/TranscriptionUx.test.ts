import { describe, it, expect } from 'vitest';

import { TranscriptionUx } from '../../src/main/TranscriptionUx';
import type { JobStore } from '@core/storage/JobStore';
import type { TranscriptionUiState } from '@ipc/channels';

/**
 * Minimal JobStore stub. TranscriptionUx only reaches the store on the
 * chunk-lifecycle paths (getChunk / countFailedChunks / listChunksForSession);
 * the meeting-limit paths exercised here short-circuit before any store access,
 * so empty defaults are enough. Cast through unknown — we implement only what
 * these tests touch.
 */
function makeStore(): JobStore {
  return {
    getChunk: () => undefined,
    countFailedChunks: () => 0,
    listChunksForSession: () => [],
  } as unknown as JobStore;
}

/** Build a ux + a live array capturing every broadcast state transition. */
function setup() {
  const broadcasts: TranscriptionUiState[] = [];
  const ux = new TranscriptionUx({
    store: makeStore(),
    broadcastToHud: (s) => broadcasts.push(s),
  });
  return { ux, broadcasts };
}

describe('TranscriptionUx — meeting limit', () => {
  it('onMeetingLimitReached flips to meeting_limit_reached', () => {
    const { ux, broadcasts } = setup();
    ux.onMeetingLimitReached('sess-1');
    expect(ux.currentState()).toEqual({ kind: 'meeting_limit_reached', sessionId: 'sess-1' });
    expect(broadcasts.at(-1)).toEqual({ kind: 'meeting_limit_reached', sessionId: 'sess-1' });
  });

  it('meeting_limit_reached outranks processing', () => {
    const { ux } = setup();
    // Recording stop puts the session into processing (elapsed past the
    // phantom threshold so the machinery engages).
    ux.onRecordingStopped('sess-1', 10_000);
    expect(ux.currentState()).toEqual({ kind: 'processing' });
    // The cap firing must override the spinner so the prompt is unmissable.
    ux.onMeetingLimitReached('sess-1');
    expect(ux.currentState()).toEqual({ kind: 'meeting_limit_reached', sessionId: 'sess-1' });
  });

  it('Dismiss falls back to processing while chunks are still in flight', () => {
    const { ux } = setup();
    ux.onRecordingStopped('sess-1', 10_000);
    ux.onMeetingLimitReached('sess-1');
    // Dismiss clears the banner; the just-stopped meeting is still uploading,
    // so the HUD lands on the spinner (then idle once it drains) — not idle
    // immediately.
    ux.onMeetingLimitDismissed();
    expect(ux.currentState()).toEqual({ kind: 'processing' });
  });

  it('Dismiss returns to idle when nothing is in flight', () => {
    const { ux } = setup();
    ux.onMeetingLimitReached('sess-1');
    ux.onMeetingLimitDismissed();
    expect(ux.currentState()).toEqual({ kind: 'idle' });
  });
});

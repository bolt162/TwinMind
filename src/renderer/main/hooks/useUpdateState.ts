/**
 * useUpdateState — single source of truth for the renderer's view of the
 * auto-updater, shared by the floating "Update" button (Layout header +
 * pre-auth screens) and the Settings → Updates card.
 *
 * Subscribes to:
 *   - `update.getState()` once + `updateStateChanged` pushes for the state
 *     machine (idle / checking / available / downloading / ready / error).
 *   - `recordingStateChanged` for the live-capture gate.
 *   - `transcriptionUiState` for the post-stop processing/upload gate.
 *
 * `installBlocked` is true while EITHER a recording is in flight (capturing)
 * OR the just-stopped session is still transcribing/uploading (HUD
 * "processing" pill). Installing in either window would either orphan the
 * in-flight chunk (capture) or skip dictation auto-paste (processing), so the
 * UI keeps the install action disabled until the pill is fully idle. The main
 * process enforces the same gate at `quitAndInstall` as a backstop.
 *
 * Works pre-auth: `UPDATE_GET_STATE` is shell-scoped and `updateStateChanged`
 * broadcasts to every window, so the sign-in / onboarding screens get the
 * same state with no extra wiring.
 */

import { useEffect, useState } from 'react';

type UpdateState = Awaited<ReturnType<typeof window.electronAPI.update.getState>>;

export type InstallBlockReason = 'recording' | 'processing' | null;

export interface UseUpdateState {
  /** Latest updater snapshot, or null until the first getState resolves. */
  readonly state: UpdateState | null;
  /** True while installing would lose work (recording or processing). */
  readonly installBlocked: boolean;
  /** Why the install is blocked, for tooltip copy. Null when not blocked. */
  readonly blockReason: InstallBlockReason;
}

export function useUpdateState(): UseUpdateState {
  const [state, setState] = useState<UpdateState | null>(null);
  const [recordingActive, setRecordingActive] = useState(false);
  const [processing, setProcessing] = useState(false);

  useEffect(() => {
    let alive = true;

    void window.electronAPI.update.getState().then((s) => {
      if (alive) setState(s);
    });
    const offUpdate = window.electronAPI.on.updateStateChanged((s) => {
      if (alive) setState(s);
    });
    // Live-capture gate: `recording` / `starting` / `stopping` all count —
    // anything mid-flight where killing the process orphans an in-progress
    // chunk. `ended` (mapped from orchestrator idle) and `paused_by_sleep`
    // do not.
    const offRec = window.electronAPI.on.recordingStateChanged((e) => {
      if (!alive) return;
      setRecordingActive(
        e.state === 'recording' || e.state === 'starting' || e.state === 'stopping',
      );
    });
    // Processing gate: the HUD shows its spinner while chunks transcribe /
    // upload after capture stops. `kind === 'processing'` is the only busy
    // state; idle/failed/dictation_limit_reached do not block an install.
    const offTx = window.electronAPI.on.transcriptionUiState((e) => {
      if (!alive) return;
      setProcessing(e.kind === 'processing');
    });

    return () => {
      alive = false;
      offUpdate();
      offRec();
      offTx();
    };
  }, []);

  const blockReason: InstallBlockReason = recordingActive
    ? 'recording'
    : processing
      ? 'processing'
      : null;

  return { state, installBlocked: blockReason !== null, blockReason };
}

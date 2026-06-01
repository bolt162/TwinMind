/**
 * UpdateButton — the single "Update" affordance, shown wherever an update can
 * be surfaced: top-right of the sign-in / onboarding screens and beside
 * "View All Memories" in the authed header.
 *
 * Renders nothing unless a verified update is downloaded and sitting `ready`
 * (`state.phase === 'ready'`). Every other phase — checking, downloading, and
 * crucially `error` — renders nothing, so transient check failures (404,
 * network) are never visible to the user.
 *
 * White button, black text, single word: "Update". Clicking it installs the
 * update (`quitAndInstall`), which quits and relaunches the app.
 *
 * Disabled while `installBlocked` (a recording is capturing, or the
 * just-stopped session is still transcribing/uploading) with a
 * state-appropriate tooltip. The main process enforces the same gate at
 * `quitAndInstall` as a backstop, so a click that slips through a state-sync
 * race is still refused.
 */

import { useState } from 'react';
import { useUpdateState } from '../hooks/useUpdateState';
import { cn } from './cn';

export function UpdateButton({ className }: { className?: string }) {
  const { state, installBlocked, blockReason } = useUpdateState();
  const [submitting, setSubmitting] = useState(false);

  if (!state || state.phase !== 'ready') return null;

  const onInstall = async () => {
    setSubmitting(true);
    try {
      // If main refuses (recording_active / not_ready) the process stays put
      // and the disabled gate flips back within milliseconds via the live
      // recording/processing subscriptions in useUpdateState.
      await window.electronAPI.update.quitAndInstall();
    } finally {
      setSubmitting(false);
    }
  };

  const title =
    blockReason === 'recording'
      ? 'Finish your recording first.'
      : blockReason === 'processing'
        ? 'Wait for transcription to finish.'
        : undefined;

  return (
    <button
      type="button"
      data-testid="update-button"
      data-update-version={state.version ?? ''}
      onClick={() => void onInstall()}
      disabled={installBlocked || submitting}
      title={title}
      className={cn(
        'flex items-center gap-1 rounded-md bg-white px-2 py-1 text-[11px] font-semibold text-black hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-40',
        className,
      )}
    >
      Update
    </button>
  );
}

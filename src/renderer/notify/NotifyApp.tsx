/**
 * NotifyApp — in-app meeting-detection toast.
 *
 * Replaces the old macOS system notification. Lives in its own always-on-top
 * window (`src/main/NotificationWindow.ts`) pinned to the top-right of the
 * active display. Main reveals the window and pushes MEETING_DETECTED when a
 * meeting is detected; this component renders the card and routes the user's
 * choice back to main via `meeting.accept` / `meeting.dismiss`.
 *
 * The window is positioned + shown/hidden by main. When no prompt is active we
 * render nothing (the window is transparent) — main hides it on resolve.
 */

import { useEffect, useRef, useState } from 'react';
import { Radio } from 'lucide-react';

/** Matches main's NotificationWindow auto-dismiss budget + the old system
 *  notification's 60 s `autoDismissMs`. The renderer owns the timer because it
 *  owns the visible card; main just hides the window when the IPC lands. */
const AUTO_DISMISS_MS = 60_000;

interface Prompt {
  readonly promptId: string;
  readonly suggestedTitle?: string;
}

export function NotifyApp() {
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [busy, setBusy] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => {
    const unsub = window.electronAPI.on.meetingDetected((e) => {
      setBusy(false);
      setPrompt({ promptId: e.promptId, suggestedTitle: e.suggestedTitle });
      clearTimer();
      timerRef.current = setTimeout(() => {
        // Time-out: tell main so it records the outcome + hides the window.
        void window.electronAPI.meeting
          .dismiss({ promptId: e.promptId, reason: 'timed_out' })
          .catch(() => {});
        setPrompt(null);
        timerRef.current = null;
      }, AUTO_DISMISS_MS);
    });
    return () => {
      unsub();
      clearTimer();
    };
  }, []);

  if (!prompt) return null;

  const onStart = () => {
    if (busy) return;
    setBusy(true);
    clearTimer();
    void window.electronAPI.meeting
      .accept({ promptId: prompt.promptId })
      .catch(() => {})
      .finally(() => setPrompt(null));
  };

  const onDismiss = () => {
    if (busy) return;
    setBusy(true);
    clearTimer();
    void window.electronAPI.meeting
      .dismiss({ promptId: prompt.promptId, reason: 'dismissed' })
      .catch(() => {})
      .finally(() => setPrompt(null));
  };

  return (
    <div className="flex h-full w-full items-start justify-end p-2">
      <div
        data-testid="meeting-notification-card"
        className="flex w-full items-center gap-3 rounded-xl border border-white/15 bg-zinc-900/95 px-3 py-2.5 shadow-xl backdrop-blur"
      >
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-zinc-200">
          <Radio className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold leading-tight text-white">
            Recording detected
          </div>
          <div className="truncate text-[12px] leading-snug text-white/65">
            Start a meeting note?
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="meeting-notification-dismiss"
            onClick={onDismiss}
            disabled={busy}
            className="rounded-md border border-white/15 bg-white/5 px-2.5 py-1 text-[12px] font-medium text-white/85 hover:bg-white/10 disabled:opacity-50"
          >
            Dismiss
          </button>
          <button
            type="button"
            data-testid="meeting-notification-start"
            onClick={onStart}
            disabled={busy}
            className="rounded-md border border-emerald-700/70 bg-emerald-900/50 px-2.5 py-1 text-[12px] font-medium text-emerald-100 hover:bg-emerald-900/70 disabled:opacity-50"
          >
            Start
          </button>
        </div>
      </div>
    </div>
  );
}

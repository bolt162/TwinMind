/**
 * Per-meeting summary affordance, shared by SessionDetail and SessionsList.
 *
 *   completed → "View Summary" — opens `${TWINMIND_APP_URL}/m/${sessionId}`
 *               externally via the host-validated MISC_OPEN_EXTERNAL_URL IPC.
 *               Always enabled (user can re-open the link even if the
 *               transcript was wiped client-side).
 *   pending   → "Syncing…" rendered as plain muted text (no button). The
 *               summary call is in flight; useSession / useSessions reload
 *               on the next push and swap this for the completed-state pill.
 *   failed    → "Generate summary" — clicking re-fires the request via
 *               SESSION_RETRY_SUMMARY. Same path the auto-trigger uses.
 *   null      → "Generate summary" — auto-trigger hasn't fired yet (e.g.
 *               chunks still landing). Clicking fires it manually.
 *
 * `hasText` disables Generate — same gate as the Copy button — because
 * the backend rejects empty-transcript summary requests with a 500.
 */

import { useState } from 'react';
import { ExternalLink, Sparkles } from 'lucide-react';
import { track } from '@/lib/analytics';

export function SummaryButton({
  sessionId,
  status,
  hasText,
  variant = 'prominent',
}: {
  sessionId: string;
  status: 'pending' | 'completed' | 'failed' | null;
  hasText: boolean;
  /**
   * Visual style for the button.
   *   prominent — dark solid/secondary pills used by the (still-dark)
   *               SessionDetail view.
   *   outline   — the Figma light pill used by the Notes list row (shares the
   *               "View all memories" pill chrome).
   */
  variant?: 'prominent' | 'outline';
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isCompleted = status === 'completed';
  const isPending = status === 'pending';
  const light = variant === 'outline';

  // Pending: no actionable affordance. Render plain muted text so the row
  // stays clickable (the parent <li> opens the detail view).
  if (isPending) {
    return (
      <span className={light ? 'text-xs text-muted-foreground' : 'text-[11px] text-zinc-400'}>
        Syncing…
      </span>
    );
  }

  // Generate requires transcript text; View has no such requirement.
  const disabled = busy || (!isCompleted && !hasText);

  const handleClick = async (e: React.MouseEvent) => {
    // Live inside a clickable list row — don't bubble into the row's open.
    e.stopPropagation();
    if (disabled) return;
    setError(null);
    if (isCompleted) {
      track('note_summary_viewed');
      // Main builds the deep link from the configured TWINMIND_APP_URL +
      // session id, then opens it externally. The renderer never crafts a
      // URL the user could be tricked into following.
      try {
        await window.electronAPI.sessions.openSummary({ sessionId });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    track('note_summary_generated');
    setBusy(true);
    try {
      await window.electronAPI.sessions.retrySummary({ sessionId });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const label = isCompleted ? 'View Summary' : 'Generate summary';

  // Light (Notes list) shares one pill chrome for both states. Prominent
  // (SessionDetail, still dark) keeps the original solid/secondary styles.
  const lightPill =
    'inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-primary/40 bg-card px-2 py-1.5 text-[13px] font-medium text-primary transition hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-card';
  const darkCompleted =
    'inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-2 py-0.5 text-[11px] font-medium text-black transition hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-white';
  const darkSecondary =
    'inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800/50 px-2 py-0.5 text-[11px] text-zinc-200 transition hover:border-zinc-600 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-zinc-800/50';
  const buttonClass = light ? lightPill : isCompleted ? darkCompleted : darkSecondary;
  const iconClass = light ? 'size-3.5' : 'h-3 w-3';

  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={handleClick}
        disabled={disabled}
        className={buttonClass}
        aria-label={label}
        title={label}
      >
        {isCompleted ? <ExternalLink className={iconClass} /> : <Sparkles className={iconClass} />}
        <span>{label}</span>
      </button>
      {error && (
        <span className={light ? 'text-xs text-destructive' : 'text-[11px] text-red-400'}>
          {error}
        </span>
      )}
    </div>
  );
}

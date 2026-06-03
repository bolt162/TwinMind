/**
 * SessionsList — recent recordings filtered by `mode`, with title and time
 * (Figma light Notes design for meetings).
 *
 * Mounted for the Notes (meeting) tab. Filters the shared list client-side
 * because the list is small (capped at 50). Clicking a card opens the
 * SessionDetail view (transcript — still on the dark theme until its own Figma
 * frame lands). A hover trash deletes (with an in-app confirm modal). The
 * Notes tab also shows a promo banner pointing at the web/mobile apps.
 */

import { Fragment, useEffect, useState } from 'react';
import { Trash2, Mic, RotateCw } from 'lucide-react';
import type { OpenSessionRequest } from '../App';
import { useSessions, type SessionListItem } from '../hooks/useSessions';
import { SessionDetail } from './SessionDetail';
import { SummaryButton } from './SummaryButton';
import { CopyMeetingTranscriptListButton } from './CopyMeetingTranscriptListButton';
import { AlertModal } from './AlertModal';
import { cn } from './cn';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { IconTile } from '@/components/ui/icon-tile';
import { CaptureNotesBars } from '@/components/icons/capture-notes-bars';
import { track } from '@/lib/analytics';
import devicePromoUrl from '@/assets/notes/notes-promo-device.png';

/**
 * Delete-flow state machine for the in-app modal:
 *   confirm        → asking the user to confirm (Delete / Cancel)
 *   deleting       → IPC in flight (spinner; close blocked)
 *   busy           → session still recording / processing (Dismiss only)
 *   backend_failed → backend delete failed, local row kept (Retry / Dismiss)
 * `label` is the human name shown in the confirm/error copy; backend_failed
 * also carries `sessionId` so Retry can re-issue the delete.
 */
type DeleteFlow =
  | { kind: 'confirm'; sessionId: string; label: string }
  | { kind: 'deleting'; label: string }
  | { kind: 'busy' }
  | { kind: 'backend_failed'; sessionId: string; label: string };

interface SessionsListProps {
  readonly mode: 'dictation' | 'meeting';
  /**
   * Deep-link request to open a specific session's detail view, pushed from
   * main (HUD recording-waveform click). The `nonce` re-fires the open even
   * for the same session id after the user has pressed Back.
   */
  readonly openSession?: OpenSessionRequest | null;
}

export function SessionsList({ mode, openSession }: SessionsListProps) {
  const { sessions, loading, reload, remove, retryFailed } = useSessions();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [deleteFlow, setDeleteFlow] = useState<DeleteFlow | null>(null);

  // One view event per mount (Notes tab).
  useEffect(() => {
    if (mode === 'meeting') track('notes_viewed');
  }, [mode]);

  // Open the requested session's detail view when a deep-link arrives. Keyed
  // on the nonce so re-requesting the same id after a Back still opens it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional — fire only on nonce bump so the same sessionId re-opens after Back.
  useEffect(() => {
    if (openSession) setSelectedId(openSession.sessionId);
  }, [openSession?.nonce]);

  // Open the in-app confirm modal (replaces the old window.confirm).
  const requestDelete = (session: SessionListItem) => {
    setDeleteFlow({
      kind: 'confirm',
      sessionId: session.id,
      label: session.title ?? session.mode,
    });
  };

  // Run the delete: show the spinner, fire the IPC, then branch on the result.
  const runDelete = async (sessionId: string, label: string) => {
    track('note_deleted');
    setDeleteFlow({ kind: 'deleting', label });
    const status = await remove(sessionId);
    if (status === 'ok') {
      setDeleteFlow(null);
    } else if (status === 'busy') {
      setDeleteFlow({ kind: 'busy' });
    } else {
      setDeleteFlow({ kind: 'backend_failed', sessionId, label });
    }
  };

  if (selectedId) {
    // Reload on Back so any title edit (or future per-session mutation) made
    // inside the detail view reflects in the row.
    return (
      <SessionDetail
        sessionId={selectedId}
        onClose={() => {
          setSelectedId(null);
          void reload(false);
        }}
      />
    );
  }

  const filtered = sessions.filter((s) => s.mode === mode);
  const modeLabel = mode === 'dictation' ? 'dictations' : 'meetings';
  const showBanner = mode === 'meeting';

  let body: React.ReactNode;
  if (loading && sessions.length === 0) {
    body = <div className="text-sm text-muted-foreground">Loading {modeLabel}…</div>;
  } else if (filtered.length === 0) {
    body = (
      <Card className="p-6 text-center text-sm text-muted-foreground">
        No {modeLabel} yet. Start one from the Home tab.
      </Card>
    );
  } else {
    body = (
      <ul className="flex flex-col gap-4">
        {filtered.map((s) => (
          <SessionRow
            key={s.id}
            session={s}
            onOpen={() => {
              track('note_opened');
              setSelectedId(s.id);
            }}
            onDelete={() => requestDelete(s)}
            onRetry={() => retryFailed(s.id)}
          />
        ))}
      </ul>
    );
  }

  return (
    <>
      <div className="flex flex-col gap-4">
        {showBanner && <NotesPromoBanner />}
        {body}
      </div>
      {deleteFlow && (
        <AlertModal
          open
          loading={deleteFlow.kind === 'deleting'}
          title={deleteModalCopy(deleteFlow, mode).title}
          message={deleteModalCopy(deleteFlow, mode).message}
          primaryLabel={deleteFlow.kind === 'confirm' ? 'Delete' : 'Retry'}
          dismissLabel={deleteFlow.kind === 'confirm' ? 'Cancel' : 'Dismiss'}
          onPrimary={
            deleteFlow.kind === 'confirm' || deleteFlow.kind === 'backend_failed'
              ? () => void runDelete(deleteFlow.sessionId, deleteFlow.label)
              : undefined
          }
          onDismiss={() => setDeleteFlow(null)}
        />
      )}
    </>
  );
}

/**
 * Promo banner — "View notes across every device". Left column has the pitch
 * and an "Open on web" button (opens the web app); right column is the Figma
 * device-mockup panel image (orange bg baked in).
 */
function NotesPromoBanner() {
  return (
    // Fixed panel height (Figma 146px). The device image keeps its natural
    // aspect (h-full w-auto, no object-cover crop) so the orange margins stay
    // intact on both sides and the phone sits at the design's inset.
    <div className="flex h-[146px] overflow-hidden rounded-2xl border border-card-border bg-card">
      {/* space-between pins the title to the top and the button to the bottom,
          matching the Figma 16px insets. */}
      <div className="flex flex-1 flex-col justify-between p-4">
        <div>
          <h3 className="text-base font-semibold text-primary">View notes across every device</h3>
          <p className="mt-2 text-xs text-[#727588]">
            Capture on mobile, desktop or apple watch and ask ChatGPT, Gemini, &amp; Claude
          </p>
        </div>
        <Button
          size="sm"
          data-testid="notes-open-web-button"
          onClick={() => {
            track('notes_open_on_web_clicked');
            void window.electronAPI.main.openWebApp().catch(() => {});
          }}
          className="w-fit rounded-full px-4"
        >
          Open on web
        </Button>
      </div>
      {/* The device image has baked-in rounded corners (transparent); paint the
          Figma orange radial gradient behind it so those corners read orange,
          not the white card. The banner's overflow-hidden clips the rest. */}
      <div className="h-full shrink-0 bg-[radial-gradient(circle_at_27%_34%,#FFCB78_0%,#AF0D00_100%)]">
        <img src={devicePromoUrl} alt="" aria-hidden className="block h-full w-auto" />
      </div>
    </div>
  );
}

function SessionRow({
  session,
  onOpen,
  onDelete,
  onRetry,
}: {
  session: SessionListItem;
  onOpen: () => void;
  onDelete: () => void;
  onRetry: () => Promise<void>;
}) {
  const isMeeting = session.mode === 'meeting';
  const startedAt = new Date(session.startedAt);
  // Length = captured audio time (max chunk.end_ms), not wall-clock-since-
  // start, so device-loss / sleep gaps aren't counted. null when no audio yet.
  const durationSec =
    session.audioDurationMs !== null && session.audioDurationMs > 0
      ? Math.round(session.audioDurationMs / 1000)
      : null;
  const isLive = session.status === 'active';
  const hasFailures = session.failedCount > 0;
  const [retrying, setRetrying] = useState(false);

  const handleRetry = async (e: React.MouseEvent) => {
    e.stopPropagation();
    track('note_retried');
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      // Keep the spinner up briefly even after the IPC returns so the user
      // sees the affordance "took effect" before the row re-renders without
      // the Retry button (failedCount drops to 0 once chunks succeed).
      setTimeout(() => setRetrying(false), 400);
    }
  };

  // Summary affordance is meeting-only and only after the recording ended;
  // Copy is meeting-only too. Active / paused / dictation rows skip the row.
  const showSummary = isMeeting && session.status === 'ended';
  const showCopy = isMeeting;
  const showActionsRow = showSummary || showCopy;

  const metaParts = [
    startedAt.toLocaleDateString(),
    startedAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
  ];
  if (durationSec !== null) metaParts.push(formatDuration(durationSec));
  if (session.status === 'paused_by_sleep') metaParts.push('paused by sleep');

  return (
    <Card
      role="button"
      tabIndex={0}
      data-testid="session-row"
      data-session-id={session.id}
      data-session-mode={session.mode}
      data-session-status={session.status}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
      aria-label={`Open ${session.title ?? `untitled ${session.mode}`}`}
      className={cn(
        'group relative flex cursor-pointer items-start gap-3 transition-colors',
        'hover:border-primary/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
      )}
    >
      <IconTile>
        {isMeeting ? <CaptureNotesBars className="size-4" /> : <Mic className="size-4" />}
      </IconTile>

      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-sm font-medium text-foreground">
            {session.title ?? `Untitled ${session.mode}`}
          </span>
          {isLive && (
            <span className="shrink-0 rounded-full bg-[#61C454]/15 px-1.5 py-0.5 text-[10px] font-medium text-[#61C454]">
              live
            </span>
          )}
        </div>

        {showActionsRow ? (
          // Copy + Summary each stopPropagation in their own handlers; the
          // empty meta area still bubbles to the row's onClick.
          <div className="flex items-center justify-between gap-2">
            <div className="flex shrink-0 items-center gap-2">
              {showCopy && (
                <CopyMeetingTranscriptListButton
                  sessionId={session.id}
                  sessionStartedAt={session.startedAt}
                  hasText={session.hasText}
                />
              )}
              {showSummary && (
                <SummaryButton
                  sessionId={session.id}
                  status={session.summaryStatus}
                  hasText={session.hasText}
                  variant="outline"
                />
              )}
            </div>
            <MetaLine parts={metaParts} className="min-w-0 overflow-hidden" />
          </div>
        ) : (
          <MetaLine parts={metaParts} />
        )}
      </div>

      {/* Hover-revealed retry + delete. Positioned absolutely so they reserve
          no layout space — the meta then sits flush to the card's right edge
          (Figma right-aligned date). Non-interactive until hover. */}
      <div className="absolute right-3 top-3 flex items-center gap-1 opacity-0 transition-opacity pointer-events-none group-hover:pointer-events-auto group-hover:opacity-100">
        {hasFailures && (
          <Button
            variant="pill"
            size="sm"
            onClick={handleRetry}
            disabled={retrying}
            className="h-8 gap-1"
            aria-label={`Retry ${session.failedCount} failed chunks`}
          >
            <RotateCw className={cn('size-3.5', retrying && 'animate-spin')} />
            Retry
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          onClick={(e) => {
            e.stopPropagation();
            onDelete();
          }}
          className="size-7"
          aria-label="Delete session"
        >
          <Trash2 className="size-3.5" />
        </Button>
      </div>
    </Card>
  );
}

/** Title + body copy for the delete modal, derived from the flow state. */
function deleteModalCopy(
  flow: DeleteFlow,
  mode: 'dictation' | 'meeting',
): { title: string; message: string } {
  const noun = mode === 'meeting' ? 'meeting' : 'dictation';
  switch (flow.kind) {
    case 'confirm':
      return {
        title: `Delete ${noun}?`,
        message: `Delete "${flow.label}"? Audio and transcripts are removed.`,
      };
    case 'deleting':
      return {
        title: `Deleting ${noun}…`,
        message: `Removing "${flow.label}".`,
      };
    case 'busy':
      return {
        title: 'Still processing',
        message: `This ${noun} is still recording or being transcribed. Try deleting it again in a moment.`,
      };
    case 'backend_failed':
      return {
        title: 'Something went wrong',
        message: `We couldn't delete "${flow.label}" from the server, so it hasn't been removed. Retry, or dismiss to leave it for now.`,
      };
  }
}

/**
 * Meta line — "date · time · length" with 5px round dots between the parts
 * (Figma ellipse separators, #727588), 8px spacing.
 */
function MetaLine({ parts, className }: { parts: string[]; className?: string }) {
  return (
    <div className={cn('flex items-center gap-2 text-xs text-[#727588]', className)}>
      {parts.map((p, i) => (
        <Fragment key={p}>
          {i > 0 && <span className="size-[5px] shrink-0 rounded-full bg-current" aria-hidden />}
          <span className="whitespace-nowrap">{p}</span>
        </Fragment>
      ))}
    </div>
  );
}

/**
 * Format a captured-audio length for the row's meta line. Past an hour it reads
 * "1h 35m" (Figma); under an hour it keeps seconds so a 1m46s clip reads
 * "1m 46s" rather than dropping to "1m".
 */
function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return m === 0 ? `${h}h` : `${h}h ${m}m`;
  if (m > 0) return s === 0 ? `${m}m` : `${m}m ${s}s`;
  return `${sec}s`;
}

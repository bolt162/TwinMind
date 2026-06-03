/**
 * SessionDetail — meeting detail / transcript view (Figma light design).
 *
 * Fetches via session.get (IPC). Renders a header card (icon, editable title,
 * date·time·length meta, Live pill) and the transcript: each chunk is a bold
 * timestamp above its text, divided by a hairline. The shell (top bar, nav,
 * "Ask me anything" footer) is provided by Layout — this view renders inside
 * it, so it only owns the Back button + header + transcript.
 *
 * Chunks without a transcript (still uploading or VAD-skipped) are absent — we
 * don't show empty placeholders.
 */

import { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, Copy, Loader2, Mic } from 'lucide-react';
import { useSession } from '../hooks/useSession';
import { SummaryButton } from './SummaryButton';
import { formatClockHHMM, formatTranscriptForClipboard } from './transcriptClipboard';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { IconTile } from '@/components/ui/icon-tile';
import { MetaLine } from '@/components/ui/meta-line';
import { LiveBadge } from '@/components/ui/live-badge';
import { CaptureNotesBars } from '@/components/icons/capture-notes-bars';
import { track } from '@/lib/analytics';

interface Props {
  readonly sessionId: string;
  readonly onClose: () => void;
}

export function SessionDetail({ sessionId, onClose }: Props) {
  const { data, error, loading } = useSession(sessionId);

  // One view event per mount.
  useEffect(() => {
    track('note_detail_viewed');
  }, []);

  return (
    <div data-testid="session-detail" data-session-id={sessionId} className="flex flex-col gap-4">
      <Button
        variant="pill"
        size="sm"
        data-testid="session-detail-back"
        onClick={onClose}
        className="h-9 w-fit gap-1"
      >
        <ChevronLeft className="size-4" />
        Back to notes
      </Button>

      {loading && !data && (
        <Card className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Loading transcript…
        </Card>
      )}

      {error && !data && <Card className="p-4 text-sm text-destructive">{error}</Card>}

      {data && <SessionHeader data={data} />}
      {data && (
        <TranscriptList
          items={data.transcripts}
          mode={data.mode}
          sessionStartedAt={data.startedAt}
          sessionId={data.id}
          sessionStatus={data.status}
          summaryStatus={data.summaryStatus}
        />
      )}
    </div>
  );
}

function SessionHeader({ data }: { data: NonNullable<ReturnType<typeof useSession>['data']> }) {
  const isMeeting = data.mode === 'meeting';
  const started = new Date(data.startedAt);
  // Duration = captured audio time, not wall-clock-since-start. Device-loss
  // pauses and similar gaps don't get counted — the chunk list is the
  // authoritative timeline.
  const durationSec =
    data.audioDurationMs !== null && data.audioDurationMs > 0
      ? Math.round(data.audioDurationMs / 1000)
      : null;

  const metaParts = [
    started.toLocaleDateString(),
    started.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
  ];
  if (durationSec !== null) metaParts.push(formatDuration(durationSec));
  if (data.status === 'paused_by_sleep') metaParts.push('paused by sleep');
  if (data.status === 'paused_by_device_loss') metaParts.push('paused (mic disconnected)');

  return (
    <Card className="flex items-center gap-3 shadow-[4px_4px_32px_0_rgba(128,115,107,0.12)]">
      <IconTile className="size-12 rounded-xl">
        {isMeeting ? <CaptureNotesBars className="size-4" /> : <Mic className="size-4" />}
      </IconTile>
      <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          <EditableTitle sessionId={data.id} initial={data.title} mode={data.mode} />
          <MetaLine parts={metaParts} className="min-w-0" />
        </div>
        {data.status === 'active' && <LiveBadge />}
      </div>
    </Card>
  );
}

/**
 * Click-to-edit title. Optimistic: the on-screen value flips immediately on
 * commit, then the IPC roundtrip runs in the background. On failure we revert
 * to the last-saved value and surface a small error caption.
 *
 * Empty / whitespace input collapses to null on the server, which the display
 * path renders back as "Untitled <mode>".
 */
function EditableTitle({
  sessionId,
  initial,
  mode,
}: {
  sessionId: string;
  initial: string | null;
  mode: 'dictation' | 'meeting';
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState<string | null>(initial);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Keep local mirror in sync when the underlying session refetches and the
  // title changed on the server side (e.g., another window's edit).
  useEffect(() => {
    if (!editing) setValue(initial);
  }, [initial, editing]);

  const startEdit = () => {
    setDraft(value ?? '');
    setError(null);
    setEditing(true);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  };

  const commit = async () => {
    const next = draft.trim() === '' ? null : draft.trim();
    setValue(next);
    setEditing(false);
    try {
      await window.electronAPI.sessions.updateTitle({ sessionId, title: next });
      track('note_renamed');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setValue(initial); // revert
    }
  };

  const cancel = () => {
    setEditing(false);
    setError(null);
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void commit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            cancel();
          }
        }}
        placeholder={`Untitled ${mode}`}
        className="w-full rounded-md border border-border bg-card px-2 py-0.5 text-base font-semibold text-foreground outline-none focus:border-ring"
      />
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={startEdit}
        title="Click to rename"
        className="line-clamp-2 block w-full rounded text-left text-base font-semibold text-foreground hover:bg-secondary/60"
      >
        {value ?? <span className="text-muted-foreground">{`Untitled ${mode}`}</span>}
      </button>
      {error && <div className="text-xs text-destructive">Couldn't save: {error}</div>}
    </>
  );
}

function TranscriptList({
  items,
  mode,
  sessionStartedAt,
  sessionId,
  sessionStatus,
  summaryStatus,
}: {
  items: ReadonlyArray<{
    chunkId: string;
    startMs: number;
    endMs: number;
    overlapPrefixMs: number;
    text: string;
  }>;
  mode: 'dictation' | 'meeting';
  sessionStartedAt: number;
  sessionId: string;
  sessionStatus: 'active' | 'ended' | 'paused_by_sleep' | 'paused_by_device_loss';
  summaryStatus: 'pending' | 'completed' | 'failed' | null;
}) {
  // Single source of truth for "is there any transcript text?" — drives the
  // Copy and Generate-summary disabled states.
  const hasText = items.some((t) => t.text.trim().length > 0);
  // Summary button only for ended meetings — the summary call needs a final
  // transcript, so active / paused meetings hide it.
  const showSummary = mode === 'meeting' && sessionStatus === 'ended';

  if (items.length === 0) {
    return (
      <Card className="p-4 text-sm text-muted-foreground">
        No transcript yet. Chunks appear here as they're transcribed.
      </Card>
    );
  }

  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-primary">Transcript</h2>
        <div className="flex items-center gap-2">
          <CopyMeetingTranscriptButton
            items={items}
            sessionStartedAt={sessionStartedAt}
            hasText={hasText}
          />
          {showSummary && (
            <SummaryButton
              sessionId={sessionId}
              status={summaryStatus}
              hasText={hasText}
              variant="outline"
            />
          )}
        </div>
      </div>
      <ol className="flex flex-col gap-6">
        {items.map((t, i) => {
          // Display the *new-content* start, hiding the 2 s overlap prepend so
          // adjacent chunks render contiguously. Meetings render the wall-clock
          // HH:MM (consistent for every chunk regardless of when transcribed);
          // dictation keeps the relative MM:SS range.
          const newContentStartMs = t.startMs + t.overlapPrefixMs;
          const label =
            mode === 'meeting'
              ? formatClockHHMM(sessionStartedAt + newContentStartMs)
              : `${formatTimestamp(newContentStartMs)} – ${formatTimestamp(t.endMs)}`;
          return (
            <li key={t.chunkId} data-testid="transcript-chunk" className="flex flex-col gap-1">
              <div className="text-sm font-semibold tabular-nums text-foreground">{label}</div>
              <div
                data-testid="transcript-chunk-text"
                className="whitespace-pre-wrap text-sm text-foreground"
              >
                {t.text}
              </div>
              {i < items.length - 1 && <div className="mt-5 border-b border-[#CED3DB]" />}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/**
 * Copy the whole meeting transcript, formatted as `[HH:MM] text\n\n…`. Uses the
 * same HH:MM derivation as the inline timestamps so copied times match the
 * screen. Empty / VAD-skipped chunks are filtered out by the shared formatter.
 * Light pill chrome matching the Notes list Copy button.
 */
function CopyMeetingTranscriptButton({
  items,
  sessionStartedAt,
  hasText,
}: {
  items: ReadonlyArray<{
    startMs: number;
    overlapPrefixMs: number;
    text: string;
  }>;
  sessionStartedAt: number;
  hasText: boolean;
}) {
  const [copied, setCopied] = useState(false);

  const text = formatTranscriptForClipboard(items, sessionStartedAt);

  const handleCopy = async () => {
    if (!hasText) return;
    try {
      await navigator.clipboard.writeText(text);
      track('note_copied');
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard write blocked — surface nothing; the user will notice the
         absence of the check icon. */
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      disabled={!hasText}
      className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-full border border-primary/40 bg-card px-3 text-[13px] font-medium text-primary transition hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-card"
      aria-label={copied ? 'Copied' : 'Copy transcript'}
      title={copied ? 'Copied' : 'Copy transcript'}
    >
      {copied ? <Check className="size-3.5 text-[#15803D]" /> : <Copy className="size-3.5" />}
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  );
}

function formatTimestamp(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

/**
 * Length for the header meta. Past an hour reads "1h 35m" (Figma); under an
 * hour keeps seconds ("1m 46s"); sub-minute is "45s".
 */
function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return m === 0 ? `${h}h` : `${h}h ${m}m`;
  if (m > 0) return s === 0 ? `${m}m` : `${m}m ${s}s`;
  return `${sec}s`;
}

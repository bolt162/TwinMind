/**
 * DictationsTiles — list view for the Dictations tab (Figma light design).
 *
 * Each dictation is a self-contained white card: a mic icon box, the absolute
 * start date + time, the captured duration, and the inline transcript (all
 * chunks concatenated). Copy / delete (and retry, when chunks failed) reveal
 * on hover so the resting card stays clean, per the design.
 *
 * The export name stays `DictationsTiles` for import stability in App.tsx even
 * though the layout is now a single-column list rather than a grid.
 */

import { useEffect, useState } from 'react';
import { Trash2, RotateCw, Mic, Copy, Check } from 'lucide-react';
import { useDictations, type DictationTile } from '../hooks/useDictations';
import { cn } from './cn';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { track } from '@/lib/analytics';

export function DictationsTiles() {
  const { dictations, loading, remove, retryFailed } = useDictations();

  // One view event per mount — consistent with home_viewed.
  useEffect(() => {
    track('dictations_viewed');
  }, []);

  // Cold-load placeholder. Subsequent refreshes leave the existing cards up
  // (React diffs in place) so the list doesn't flash.
  if (loading && dictations.length === 0) {
    return <div className="text-sm text-muted-foreground">Loading dictations…</div>;
  }
  if (dictations.length === 0) {
    return (
      <Card className="p-6 text-center text-sm text-muted-foreground">
        No dictations yet. Hold the dictation hotkey to record one.
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {dictations.map((d) => (
        <DictationCard
          key={d.id}
          dictation={d}
          onDelete={() => remove(d.id)}
          onRetry={() => retryFailed(d.id)}
        />
      ))}
    </div>
  );
}

function DictationCard({
  dictation,
  onDelete,
  onRetry,
}: {
  dictation: DictationTile;
  onDelete: () => void;
  onRetry: () => Promise<void>;
}) {
  const [retrying, setRetrying] = useState(false);
  const [copied, setCopied] = useState(false);
  const started = new Date(dictation.startedAt);
  const { date, time } = formatStartedParts(started);
  // Captured-audio duration (max chunk.end_ms), not wall-clock — see
  // session.get IPC handler for the rationale.
  const durationSec =
    dictation.audioDurationMs !== null && dictation.audioDurationMs > 0
      ? Math.round(dictation.audioDurationMs / 1000)
      : null;
  const isLive = dictation.status === 'active';
  const hasFailures = dictation.failedCount > 0;
  const fullText = dictation.transcripts.map((t) => t.text).join(' ').trim();
  const hasText = fullText.length > 0;

  const handleRetry = async (e: React.MouseEvent) => {
    e.stopPropagation();
    track('dictation_retried');
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!hasText) return;
    try {
      await navigator.clipboard.writeText(fullText);
      track('dictation_copied');
      setCopied(true);
      // Brief visual confirmation; reset after a beat so the user can copy
      // again without reloading the page.
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard write blocked — surface nothing; the user will notice the
         absence of the check icon. */
    }
  };

  return (
    <Card
      data-testid="dictation-tile"
      data-dictation-id={dictation.id}
      data-dictation-status={dictation.status}
      className="group flex flex-col gap-3 transition-colors hover:border-primary/40"
    >
      <header className="flex items-start gap-3">
        {/* Mic icon box — Figma: 40×40, #EEF7FB on a #B2CBD9 hairline. */}
        <div className="flex size-10 shrink-0 items-center justify-center rounded-[10px] border border-border bg-[#EEF7FB]">
          <Mic className="size-4 text-primary" />
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground">{date}</span>
            <span className="text-sm font-medium text-foreground">{time}</span>
            {isLive && (
              <span className="rounded-full bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
                live
              </span>
            )}
            {dictation.status === 'paused_by_sleep' && (
              <span className="text-[10px] text-[#B45309]">paused by sleep</span>
            )}
          </div>
          {durationSec !== null && (
            <div className="text-xs text-[#727588]">{formatDuration(durationSec)}</div>
          )}
        </div>

        {/* Hover-revealed actions. Retry uses the "View all memories" pill
            chrome (sized to the word); copy/delete are ghost icon buttons. */}
        <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
          {hasFailures && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleRetry}
              disabled={retrying}
              className="h-8 gap-1 rounded-full border-primary/40 px-3 text-[13px] font-medium text-primary hover:bg-primary/5"
              aria-label={`Retry ${dictation.failedCount} failed chunks`}
            >
              <RotateCw className={cn('size-3.5', retrying && 'animate-spin')} />
              Retry
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            onClick={handleCopy}
            disabled={!hasText}
            className="size-7"
            aria-label={copied ? 'Copied' : 'Copy transcript'}
            title={copied ? 'Copied' : 'Copy transcript'}
          >
            {copied ? <Check className="size-3.5 text-[#15803D]" /> : <Copy className="size-3.5" />}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={(e) => {
              e.stopPropagation();
              if (confirm('Delete this dictation? Audio and transcript are removed.')) {
                track('dictation_deleted');
                onDelete();
              }
            }}
            className="size-7"
            aria-label="Delete dictation"
          >
            <Trash2 className="size-3.5" />
          </Button>
        </div>
      </header>

      <div className="whitespace-pre-wrap break-words text-sm text-foreground">
        {hasText ? (
          fullText
        ) : isLive ? (
          <span className="italic text-muted-foreground">Listening…</span>
        ) : (
          <span className="italic text-muted-foreground">No transcript yet.</span>
        )}
      </div>
    </Card>
  );
}

/** Absolute date + time parts, e.g. { date: "May 27", time: "6:03 PM" }. */
function formatStartedParts(d: Date): { date: string; time: string } {
  return {
    date: d.toLocaleDateString([], { month: 'short', day: 'numeric' }),
    time: d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
  };
}

function formatDuration(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s === 0 ? `${m}m` : `${m}m ${s}s`;
}

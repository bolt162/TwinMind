/**
 * Copy a meeting's transcript from the SessionsList row — fetches the
 * transcript via `sessions.get` on click (the list IPC doesn't include
 * chunks, since pre-loading 50 sessions' worth would be wasteful).
 *
 * Light pill chrome (Figma "Copy" button); shares the look of the row's
 * "View summary" pill. The output format matches SessionDetail's copy button
 * via the shared `transcriptClipboard` formatter.
 *
 * Disabled when the row's `hasText` is false (same gate the detail view
 * uses). Fetch failures surface as a small inline error.
 */

import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { formatTranscriptForClipboard } from './transcriptClipboard';
import { track } from '@/lib/analytics';

export function CopyMeetingTranscriptListButton({
  sessionId,
  sessionStartedAt,
  hasText,
}: {
  sessionId: string;
  sessionStartedAt: number;
  hasText: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const disabled = !hasText || busy;

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (disabled) return;
    setError(null);
    setBusy(true);
    try {
      const r = await window.electronAPI.sessions.get({ sessionId });
      const text = formatTranscriptForClipboard(r.transcripts, sessionStartedAt);
      await navigator.clipboard.writeText(text);
      track('note_copied');
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        data-testid="session-row-copy-button"
        data-copied={copied ? 'true' : 'false'}
        onClick={handleCopy}
        disabled={disabled}
        className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-primary/40 bg-card px-2 py-1.5 text-[13px] font-medium text-primary transition hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-card"
        aria-label={copied ? 'Copied' : 'Copy transcript'}
        title={copied ? 'Copied' : 'Copy transcript'}
      >
        {copied ? <Check className="size-3.5 text-[#15803D]" /> : <Copy className="size-3.5" />}
        <span>{copied ? 'Copied' : 'Copy'}</span>
      </button>
      {error && <span className="text-xs text-destructive">{error}</span>}
    </div>
  );
}

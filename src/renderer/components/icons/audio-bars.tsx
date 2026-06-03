/**
 * AudioBars — three vertical strokes (short / tall / medium), the Figma audio
 * mark used on the audio-capture onboarding card (`perm-audio.svg`). Reused as
 * the Notes-tab icon, the meeting/session list + detail icon, and the Settings
 * "System audio capture" row so all of those surfaces share one airy glyph.
 *
 * Inline SVG (not an <img>) so `stroke="currentColor"` inherits the surrounding
 * text color — tiles tint it blue, etc. Size via the `className` the caller
 * passes (e.g. `size-4`). The HUD's floating Capture-Notes button keeps its own
 * tighter equalizer bars and is intentionally NOT swapped to this.
 */

import { cn } from '@/lib/utils';

export function AudioBars({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 18 18"
      fill="none"
      className={cn('shrink-0', className)}
      aria-hidden="true"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M9 1.74365L9 16.2507M2.96338 5.88853L2.96338 14.1783M15.0381 4.85231L15.0381 14.1783"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

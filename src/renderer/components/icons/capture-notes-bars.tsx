/**
 * CaptureNotesBars — three vertical bars (short-tall-short), the "capture
 * notes" equalizer mark. Matches the Figma Notes tab + card icon and the HUD's
 * Capture Notes button. `bg-current` so the bars inherit the surrounding text
 * color; size via the `className` the caller passes (e.g. `size-4`).
 */

import { cn } from '@/lib/utils';

export function CaptureNotesBars({ className }: { className?: string }) {
  return (
    <span
      className={cn('inline-flex shrink-0 items-center justify-center gap-[1.5px]', className)}
      aria-hidden
    >
      <span className="block w-[1.5px] rounded-full bg-current" style={{ height: 7 }} />
      <span className="block w-[1.5px] rounded-full bg-current" style={{ height: 13 }} />
      <span className="block w-[1.5px] rounded-full bg-current" style={{ height: 7 }} />
    </span>
  );
}

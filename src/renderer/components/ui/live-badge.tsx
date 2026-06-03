/**
 * LiveBadge — the "Live" status pill for an in-progress recording. Solid green
 * (#22873A) with white text, per the Figma meeting-detail header. Shared across
 * the Notes list, Dictations list, and meeting-detail views.
 */

import { cn } from '@/lib/utils';

export function LiveBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded-full bg-[#22873A] px-1.5 py-0.5 text-[11px] font-medium leading-none text-white',
        className,
      )}
    >
      Live
    </span>
  );
}

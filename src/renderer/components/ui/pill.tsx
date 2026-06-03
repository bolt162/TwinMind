/**
 * Pill — the small rounded chip from the Figma Home design (the "Pill"
 * component): a white surface with a hairline blue border and brand-blue
 * label. Used inline to render hotkey combos (e.g. `Right ⌘ + Right ⇧ + S`)
 * and the "Capture Notes" reference inside instruction copy.
 *
 * Figma spec: bg #FFFFFF, 0.6px border #B2CBD9, radius 99px, padding 6/12,
 * height 28, Body/B3 (Inter 500 / 14) in #0B4F75.
 */

import * as React from 'react';
import { cn } from '@/lib/utils';

const Pill = React.forwardRef<HTMLSpanElement, React.HTMLAttributes<HTMLSpanElement>>(
  ({ className, ...props }, ref) => {
    return (
      <span
        ref={ref}
        data-slot="pill"
        className={cn(
          'inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-full border border-border bg-card px-3 align-middle text-sm font-medium text-primary',
          className,
        )}
        {...props}
      />
    );
  },
);
Pill.displayName = 'Pill';

export { Pill };

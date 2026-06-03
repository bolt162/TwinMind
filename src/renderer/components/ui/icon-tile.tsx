/**
 * IconTile — the 40×40 rounded light-blue tile that holds a card's leading
 * icon (Figma: #EEF7FB fill on a #B2CBD9 hairline, radius 10). Shared by the
 * Dictations and Notes cards so the icon chrome lives in one place.
 */

import * as React from 'react';
import { cn } from '@/lib/utils';

const IconTile = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      data-slot="icon-tile"
      className={cn(
        'flex size-10 shrink-0 items-center justify-center rounded-[10px] border border-border bg-[#EEF7FB] text-primary',
        className,
      )}
      {...props}
    />
  ),
);
IconTile.displayName = 'IconTile';

export { IconTile };

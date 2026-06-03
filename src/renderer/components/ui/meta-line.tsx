/**
 * MetaLine — "date · time · length" style meta row with 5px round dot
 * separators between the parts (Figma ellipse separators, #727588, 8px gap).
 * Shared by the Notes list rows and the meeting-detail header.
 */

import { Fragment } from 'react';
import { cn } from '@/lib/utils';

export function MetaLine({ parts, className }: { parts: string[]; className?: string }) {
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

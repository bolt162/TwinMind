/**
 * Switch — toggle control matching the Figma settings design (35×20 pill,
 * green ON / grey OFF, white knob with a soft shadow). Dependency-free
 * (button + role="switch") rather than Radix, per project preference; still
 * keyboard-operable as a native button and exposes aria-checked.
 */

import * as React from 'react';
import { cn } from '@/lib/utils';

export interface SwitchProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}

const Switch = React.forwardRef<HTMLButtonElement, SwitchProps>(
  ({ checked, onCheckedChange, className, ...props }, ref) => (
    <button
      ref={ref}
      type="button"
      role="switch"
      aria-checked={checked}
      data-slot="switch"
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full outline-none transition-colors',
        'focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'bg-toggle-on' : 'bg-[#9FA6B5]',
        className,
      )}
      {...props}
    >
      <span
        className={cn(
          'pointer-events-none absolute left-0.5 size-4 rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.25)] transition-transform',
          checked && 'translate-x-4',
        )}
      />
    </button>
  ),
);
Switch.displayName = 'Switch';

export { Switch };

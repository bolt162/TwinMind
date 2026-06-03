/**
 * Button — shadcn primitive (new-york), wired to the TwinMind light tokens.
 *
 * Variants map onto the Figma button styles:
 *   - default   → solid brand blue (primary actions)
 *   - secondary → soft blue tint
 *   - outline   → white surface + hairline border (the "View all memories" /
 *                 "Ask me anything" pill chrome lives here)
 *   - ghost     → transparent until hover (inactive nav tabs)
 *   - link      → inline text button
 *
 * Note: the upstream shadcn button supports an `asChild` Slot prop. We omit it
 * to avoid pulling in `@radix-ui/react-slot`; no current usage needs it. Add it
 * back (and the dep) if a call site requires polymorphic rendering.
 */

import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:bg-primary/90',
        secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/80',
        outline:
          'border border-border bg-card text-foreground hover:bg-secondary/60',
        ghost: 'text-muted-foreground hover:bg-secondary/60 hover:text-primary',
        destructive:
          'bg-destructive text-destructive-foreground hover:bg-destructive/90',
        link: 'text-primary underline-offset-4 hover:underline',
        // Rounded outline pill on a white surface (Figma): View all memories,
        // Retry, Copy, View summary. Pair with size="sm".
        pill: 'rounded-full border border-primary/40 bg-card text-[13px] font-medium text-primary hover:bg-primary/5',
      },
      size: {
        default: 'h-9 px-4 py-2',
        sm: 'h-8 gap-1.5 px-3',
        lg: 'h-10 px-6',
        icon: 'size-9',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, type = 'button', ...props }, ref) => {
    return (
      <button
        ref={ref}
        type={type}
        data-slot="button"
        className={cn(buttonVariants({ variant, size, className }))}
        {...props}
      />
    );
  },
);
Button.displayName = 'Button';

export { Button, buttonVariants };

/**
 * Card — shadcn primitive wired to the TwinMind light tokens.
 *
 * The white surface used across list/detail views (Dictations, Notes, …):
 * `bg-card` (#FFFFFF) with a soft `border-card` hairline and `rounded-2xl`
 * (16px) to match the Figma cards. Header/Content/Footer are optional layout
 * slots; simple cards can drop their own children straight into <Card>.
 */

import * as React from 'react';
import { cn } from '@/lib/utils';

const Card = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      data-slot="card"
      className={cn('rounded-2xl border border-card-border bg-card p-3 text-card-foreground', className)}
      {...props}
    />
  ),
);
Card.displayName = 'Card';

const CardHeader = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} data-slot="card-header" className={cn('flex items-start gap-3', className)} {...props} />
  ),
);
CardHeader.displayName = 'CardHeader';

const CardContent = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} data-slot="card-content" className={cn(className)} {...props} />
  ),
);
CardContent.displayName = 'CardContent';

export { Card, CardHeader, CardContent };

/**
 * `cn` — Tailwind class merge helper (shadcn standard location).
 *
 * Wraps clsx + tailwind-merge so component code can write
 * `cn('p-4', isActive && 'bg-primary', className)` and get a single sane
 * className without duplicate/conflicting utilities. The generated
 * `components/ui/*` primitives import this from `@/lib/utils`.
 *
 * The older `main/components/cn.ts` re-exports from here so existing relative
 * imports keep working without churn.
 */

import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

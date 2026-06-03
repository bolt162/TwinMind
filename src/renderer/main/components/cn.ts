/**
 * `cn` — re-export of the canonical Tailwind merge helper.
 *
 * The implementation now lives at `@/lib/utils` (shadcn standard location);
 * this thin re-export keeps existing `./cn` relative imports working.
 */

export { cn } from '@/lib/utils';

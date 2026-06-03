/**
 * GlassPhotoCard — the photo-background "Op 5" card from the Figma onboarding
 * designs. Shared by the sign-in screen, the onboarding welcome step, and the
 * "You're all set" modal.
 *
 * Figma spec: radius 24 (rounded-3xl), 1px #454652 hairline, a cover-fit photo
 * fill (`card-bg.png`), and a soft drop shadow (0 4 15 rgba(0,0,0,.1)). Inner
 * padding + gap differ per usage, so those are passed via `className` — the
 * shell only owns the surface chrome.
 */

import * as React from 'react';
import cardBgUrl from '@/assets/onboarding/card-bg.png';
import { cn } from '@/lib/utils';

const GlassPhotoCard = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, style, ...props }, ref) => (
    <div
      ref={ref}
      data-slot="glass-photo-card"
      className={cn(
        'relative w-full max-w-[432px] overflow-hidden rounded-3xl border border-[#454652] bg-cover bg-center shadow-[0_4px_15px_rgba(0,0,0,0.1)]',
        className,
      )}
      // Two-layer fill from Figma: an 80% black wash composited OVER the nebula
      // photo. The wash is the FIRST background-image layer (CSS paints layers
      // front-to-back), darkening the photo to near-black so the white serif
      // heading reads cleanly.
      style={{
        backgroundImage: `linear-gradient(rgba(0,0,0,0.8), rgba(0,0,0,0.8)), url(${cardBgUrl})`,
        ...style,
      }}
      {...props}
    />
  ),
);
GlassPhotoCard.displayName = 'GlassPhotoCard';

export { GlassPhotoCard };

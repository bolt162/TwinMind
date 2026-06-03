/**
 * OnboardingCardButton — the white pill CTA that sits inside the photo glass
 * card (Figma "Component 60"): "Sign in to continue", "Get started",
 * "Open TwinMind".
 *
 * Structure is a 6px translucent ring (outer 378×70, rgba(255,255,255,.2) fill
 * + rgba(255,255,255,.6) hairline + Shadow LX) wrapping a solid white inner
 * pill (366×58). Label is Helvetica Neue Medium 18 in brand blue (#0B4F75),
 * with an optional leading glyph (the Google "G").
 */

import * as React from 'react';
import { cn } from '@/lib/utils';

// Figma "Shadow LX" — the soft purple-tinted lift shared by the card buttons.
const SHADOW_LX =
  '0px 1.152px 3.456px 0px rgba(56,6,105,0.05), 0px 5.76px 5.76px 0px rgba(56,6,105,0.05), -0.5px -0.5px 1px 0px rgba(56,6,105,0.04)';

interface OnboardingCardButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** Optional leading glyph (e.g. the Google mark). */
  readonly icon?: React.ReactNode;
}

const OnboardingCardButton = React.forwardRef<HTMLButtonElement, OnboardingCardButtonProps>(
  ({ className, children, icon, type = 'button', ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      data-slot="onboarding-card-button"
      className={cn(
        'flex w-full max-w-[378px] items-center justify-center rounded-full border border-white/60 bg-white/20 p-1.5 transition-colors disabled:cursor-not-allowed disabled:opacity-60',
        className,
      )}
      style={{ boxShadow: SHADOW_LX }}
      {...props}
    >
      <span className="flex h-[58px] w-full items-center justify-center gap-3 rounded-full bg-white px-3 hover:bg-white/95">
        {icon}
        <span
          className="text-[18px] font-medium tracking-[-0.01em] text-primary"
          style={{ fontFamily: '"Helvetica Neue", Helvetica, Arial, sans-serif' }}
        >
          {children}
        </span>
      </span>
    </button>
  ),
);
OnboardingCardButton.displayName = 'OnboardingCardButton';

export { OnboardingCardButton };

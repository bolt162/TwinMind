/**
 * WizardNextButton — the full-width primary "Next" pill pinned to the bottom of
 * each onboarding permission/hotkey screen (Figma "Frame 2147238808").
 *
 * Spec: h54, radius full, brand-blue fill, Inter SemiBold 18 white, Shadow LX.
 * When `disabled` it drops to 60% opacity (the Figma "inactive" state used on
 * the Microphone step until the grant lands).
 */

import * as React from 'react';
import { cn } from '@/lib/utils';

const SHADOW_LX =
  '0px 1.152px 3.456px 0px rgba(56,6,105,0.05), 0px 5.76px 5.76px 0px rgba(56,6,105,0.05), -0.5px -0.5px 1px 0px rgba(56,6,105,0.04)';

const WizardNextButton = React.forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement>
>(({ className, children, type = 'button', ...props }, ref) => (
  <button
    ref={ref}
    type={type}
    data-slot="wizard-next-button"
    className={cn(
      'flex h-[54px] w-full items-center justify-center rounded-full bg-primary text-[18px] font-semibold tracking-[-0.01em] text-primary-foreground transition-opacity hover:bg-primary/95 disabled:pointer-events-none disabled:opacity-60',
      className,
    )}
    style={{ boxShadow: SHADOW_LX }}
    {...props}
  >
    {children}
  </button>
));
WizardNextButton.displayName = 'WizardNextButton';

export { WizardNextButton };

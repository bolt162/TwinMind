/**
 * PermissionCard — the white status card on each onboarding permission step
 * (Figma mic/audio/accessibility, granted + ungranted variants).
 *
 * Spec: white surface, radius 16, #D3E5EE hairline (`border-card-border`),
 * Shadow High (4 4 32 rgba(128,115,107,.12)), 12px padding. A 48×48 light-blue
 * icon tile (#EEF7FB / #B2CBD9 hairline / radius 12) leads the row.
 *
 *   ungranted → small grey helper line + a brand-blue "Enable…" action pill.
 *   granted   → green "Granted" label + a green check on the right.
 */

import tickGreenUrl from '@/assets/onboarding/tick-green.svg';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface PermissionCardProps {
  /** Leading icon source (blue 18px glyph). */
  readonly iconSrc: string;
  readonly granted: boolean;
  /** Grey helper line shown in the ungranted state. */
  readonly helper: string;
  /** Label on the blue action pill (e.g. "Enable microphone"). */
  readonly actionLabel: string;
  readonly onAction: () => void;
  readonly actionTestId?: string;
  readonly className?: string;
}

export function PermissionCard({
  iconSrc,
  granted,
  helper,
  actionLabel,
  onAction,
  actionTestId,
  className,
}: PermissionCardProps) {
  return (
    <div
      data-slot="permission-card"
      data-granted={granted ? 'true' : 'false'}
      className={cn(
        'flex items-center justify-between gap-3 rounded-2xl border border-card-border bg-card p-3 shadow-[4px_4px_32px_0_rgba(128,115,107,0.12)]',
        className,
      )}
    >
      <div className="flex items-center gap-3">
        <div className="flex size-12 shrink-0 items-center justify-center rounded-xl border border-border bg-[#EEF7FB]">
          <img src={iconSrc} alt="" aria-hidden className="size-[18px]" />
        </div>
        {granted ? (
          <span className="text-base font-semibold text-[#22873A]">Granted</span>
        ) : (
          <span className="text-xs font-medium leading-[140%] text-[#727588]">{helper}</span>
        )}
      </div>

      {granted ? (
        <img src={tickGreenUrl} alt="Granted" className="size-8 shrink-0" />
      ) : (
        <Button
          data-testid={actionTestId}
          onClick={onAction}
          className="h-10 shrink-0 rounded-[20px] border border-primary/20 px-3 text-xs font-medium"
        >
          {actionLabel}
        </Button>
      )}
    </div>
  );
}

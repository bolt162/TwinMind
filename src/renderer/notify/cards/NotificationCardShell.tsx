/**
 * NotificationCardShell — the shared chrome for every notification card, per
 * the Figma banner frames. Renders the gradient panel, the orange accent bar,
 * the title/subtitle text column, a right-aligned action slot (the white
 * "pill" button), and the circular dismiss "X" that reveals on hover and
 * overflows the card's top-left corner.
 *
 * The card type-specific bits (icon, labels, which IPC the buttons call) live
 * in MeetingDetectedCard / CalendarReminderCard and are passed in as `action`.
 *
 * Sizing comes from `@ipc/notificationLayout` — the single source of truth
 * shared with main's window sizing, so the OS window always frames the stack.
 */

import type { ReactNode } from 'react';
import { CARD_HEIGHT_PX, CARD_WIDTH_PX } from '@ipc/notificationLayout';
import { DismissXIcon } from './icons';

interface NotificationCardShellProps {
  readonly title: string;
  readonly subtitle: string;
  /** The right-aligned pill button (varies per card type). */
  readonly action: ReactNode;
  readonly onDismiss: () => void;
  /** data-testid for the card root (e2e/test selectors). */
  readonly rootTestId: string;
  /** data-testid for the hover dismiss button. */
  readonly dismissTestId: string;
}

export function NotificationCardShell({
  title,
  subtitle,
  action,
  onDismiss,
  rootTestId,
  dismissTestId,
}: NotificationCardShellProps) {
  return (
    <div className="group relative">
      {/* Hover-reveal dismiss. Overflows the card's top-left corner (~10px);
          the window reserves transparent pad (STACK_PAD_PX) so it never clips.
          Kept non-interactive until hover so it can't be clicked while hidden. */}
      <button
        type="button"
        aria-label="Dismiss"
        data-testid={dismissTestId}
        onClick={onDismiss}
        className="absolute -left-2.5 -top-2.5 z-10 pointer-events-none opacity-0 transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100"
      >
        <DismissXIcon className="h-5 w-5" />
      </button>

      <div
        data-testid={rootTestId}
        style={{ width: CARD_WIDTH_PX, height: CARD_HEIGHT_PX }}
        className="flex items-center gap-3 overflow-hidden rounded-xl border-[0.4px] border-[#9FA6B5] bg-[linear-gradient(90deg,#041924_6%,#0F608A_91%)] p-3 shadow-[0_4px_10px_0_rgba(0,0,0,0.15)] backdrop-blur-[15px]"
      >
        {/* Orange accent bar (Figma "Line 125"). */}
        <div className="h-8 w-1 shrink-0 rounded-full bg-[#FF7400]" />

        {/* Title + subtitle. Flexes to fill the space the pill leaves (~170px,
            matching the design) and truncates to one line — so a long title or
            a wide pill shrinks the TEXT, never the pill's right margin. */}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="truncate text-[16px] font-semibold leading-tight text-white">{title}</div>
          <div className="truncate text-[12px] font-normal leading-none text-white">{subtitle}</div>
        </div>

        {/* Action pill — fixed size, right-aligned by the flexing title column,
            stretched to the content height. Keeps an even 12px margin on top,
            bottom, and right. */}
        {action}
      </div>
    </div>
  );
}

/**
 * The shared white "pill" action button (Figma "Frame 2147228221"). Both cards
 * use the same chrome; only the icon + labels inside differ.
 */
export function PillButton({
  children,
  onClick,
  disabled,
  testId,
}: {
  readonly children: ReactNode;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly testId: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      disabled={disabled}
      // self-stretch fills the card's content box (≈49px) for equal top/bottom/
      // right margins. The hover tint (white → #EAECEF) is the button's own
      // :hover, so it fires only over the button, never on banner-wide hover.
      className="flex shrink-0 items-center justify-center gap-2 self-stretch rounded-lg border-[0.5px] border-[#9FA6B5] bg-white px-3 shadow-[0_4px_15px_0_rgba(255,255,255,0.1)] backdrop-blur-[90px] transition-colors hover:bg-[#EAECEF] disabled:opacity-50"
    >
      {children}
    </button>
  );
}

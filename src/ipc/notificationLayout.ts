/**
 * notificationLayout — single source of truth for the in-app notification
 * card + window geometry, shared by main (OS window sizing) and the renderer
 * (card CSS). Keeping these in one place stops the window size from drifting
 * away from the rendered stack — drift would leave a transparent click
 * dead-zone or clip the cards / their hover affordances.
 *
 * Geometry mirrors the Figma banner frames (`Mac App + Watch`): the visible
 * card is 381 × 73, and a uniform transparent pad around the stack covers both
 * the card drop-shadow and the circular dismiss "X" that overflows each card's
 * top-left corner (~10px) on hover.
 */

/**
 * Visible card (the gradient banner) dimensions, px, matching the Figma frame
 * (381 × 73). The title is single-line (truncated), so the card height is
 * fixed: a 12px-padded content box that the action pill stretches to fill,
 * giving the pill equal 12px margins on top, bottom, and right.
 */
export const CARD_WIDTH_PX = 381;
export const CARD_HEIGHT_PX = 73;

/** Vertical gap between stacked cards, px. Mirrors the renderer's `gap-2`. */
export const CARD_GAP_PX = 8;

/**
 * Transparent padding reserved around the stack, px. Mirrors the renderer's
 * `p-3`. Must be ≥ the hover-X overflow (~10px) so the X is never clipped, and
 * gives the drop-shadow room to render.
 */
export const STACK_PAD_PX = 12;

/** Window width: the card plus padding on both sides. */
export const NOTIFICATION_WINDOW_WIDTH_PX = STACK_PAD_PX * 2 + CARD_WIDTH_PX;

/**
 * Window height needed to frame `n` stacked cards. n≤0 collapses to a single
 * card's worth of height (the window is hidden when empty anyway).
 */
export function notificationWindowHeight(n: number): number {
  const cards = Math.max(1, n);
  return STACK_PAD_PX * 2 + cards * CARD_HEIGHT_PX + (cards - 1) * CARD_GAP_PX;
}

/**
 * AlertModal — a small centered modal for one-off alerts / confirmations that
 * need a primary action and/or a dismiss. Built on Radix Dialog (focus trap,
 * ESC/overlay close, AX roles) and styled to match the app's dark surfaces.
 *
 * Used by SessionsList for the meeting-delete flow:
 *   - confirm        → title + message + Delete / Cancel
 *   - loading        → title + message + spinner (actions hidden, close blocked)
 *   - backend_failed → title + message + Retry / Dismiss
 *   - busy           → title + message + Dismiss only (no Retry)
 *
 * The primary button is optional: omit `onPrimary` for a dismiss-only alert.
 */

import * as Dialog from '@radix-ui/react-dialog';
import { Loader2 } from 'lucide-react';
import { cn } from './cn';

export interface AlertModalProps {
  readonly open: boolean;
  readonly title: string;
  readonly message: string;
  /** Label for the primary button. Defaults to "Retry". Ignored without `onPrimary`. */
  readonly primaryLabel?: string;
  /** Label for the dismiss button. Defaults to "Dismiss". */
  readonly dismissLabel?: string;
  /** When provided, renders a primary button that calls this on click. */
  readonly onPrimary?: () => void;
  /** Called when the user dismisses (button, ESC, or overlay click). */
  readonly onDismiss: () => void;
  /**
   * When true, the modal shows a spinner in place of its action buttons and
   * blocks dismissal (ESC / overlay / buttons) — used while an action the user
   * triggered (e.g. the backend delete) is in flight.
   */
  readonly loading?: boolean;
}

export function AlertModal({
  open,
  title,
  message,
  primaryLabel = 'Retry',
  dismissLabel = 'Dismiss',
  onPrimary,
  onDismiss,
  loading = false,
}: AlertModalProps) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        // Radix fires open=false for ESC / overlay click / close — treat all
        // of those as a dismiss so the caller can clear its state. While
        // loading, swallow the close so an in-flight action can't be abandoned
        // out from under itself.
        if (!next && !loading) onDismiss();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
        <Dialog.Content
          data-testid="alert-modal"
          // Block Radix's auto-close affordances while loading so the spinner
          // can't be ESC'd / outside-clicked away mid-request.
          onEscapeKeyDown={(e) => {
            if (loading) e.preventDefault();
          }}
          onPointerDownOutside={(e) => {
            if (loading) e.preventDefault();
          }}
          onInteractOutside={(e) => {
            if (loading) e.preventDefault();
          }}
          className={cn(
            'fixed left-1/2 top-1/2 z-50 w-[min(22rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2',
            'rounded-lg border border-zinc-800 bg-zinc-900 p-5 shadow-xl',
            'focus:outline-none',
          )}
        >
          <Dialog.Title className="text-sm font-semibold text-zinc-100">{title}</Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-zinc-400">{message}</Dialog.Description>
          {loading ? (
            <div
              className="mt-5 flex items-center justify-end gap-2 text-xs text-zinc-400"
              data-testid="alert-modal-loading"
            >
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Working…</span>
            </div>
          ) : (
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                data-testid="alert-modal-dismiss"
                onClick={onDismiss}
                className={cn(
                  'rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200',
                  'hover:bg-zinc-700 focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500',
                )}
              >
                {dismissLabel}
              </button>
              {onPrimary && (
                <button
                  type="button"
                  data-testid="alert-modal-primary"
                  onClick={onPrimary}
                  className={cn(
                    'rounded-md bg-zinc-100 px-3 py-1.5 text-xs font-medium text-zinc-900',
                    'hover:bg-white focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-400',
                  )}
                >
                  {primaryLabel}
                </button>
              )}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

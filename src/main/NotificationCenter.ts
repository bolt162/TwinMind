/**
 * NotificationCenter — main-side registry + lifecycle owner for the in-app
 * notification stack rendered in the NotificationWindow.
 *
 * Single source of truth for the cards on screen. Holds every active card
 * (meeting-detection prompts + calendar reminders), owns their auto-dismiss
 * timers, caps the visible stack, sizes the window to fit, and broadcasts the
 * full snapshot to the notify renderer on every change. The renderer is a pure
 * presenter — it never owns timing.
 *
 * Card identity:
 *   - meeting_detected → id `md:<promptId>`
 *   - calendar_reminder → id `cal:<eventId>`  (one card per event; a re-fire
 *     after a reschedule just replaces it)
 *
 * Stacking + cap: at most MAX_VISIBLE_CARDS show at once. Priority is
 * meeting-detection first (a recording is happening NOW), then calendar
 * reminders by soonest start. Overflow cards stay tracked (timers keep
 * running) but are hidden until a slot frees; the dropped count is logged so a
 * cap is never silent.
 */

import type { IpcBridgeMain } from '@ipc/bridge.main';
import { PUSH, type NotifyCard, type NotifyMeetingPlatform } from '@ipc/channels';
import { notificationWindowHeight } from '@ipc/notificationLayout';
import type { NotificationWindow } from './NotificationWindow';
import { type Logger, noopLogger } from '@core/observability/Logger';

/** Max cards shown at once (meeting-detection + up to 2 calendar reminders). */
export const MAX_VISIBLE_CARDS = 3;

interface CardEntry {
  readonly card: NotifyCard;
  /** Auto-dismiss timer; cleared on explicit removal / replacement. */
  timer: ReturnType<typeof setTimeout> | null;
  /** Called when the auto-dismiss timer fires (NOT on explicit removal). */
  readonly onAutoDismiss: () => void;
}

export interface NotificationCenterDeps {
  readonly window: NotificationWindow;
  readonly bridge: IpcBridgeMain;
  readonly logger?: Logger;
}

export class NotificationCenter {
  private readonly entries = new Map<string, CardEntry>();
  private readonly logger: Logger;

  constructor(private readonly deps: NotificationCenterDeps) {
    this.logger = deps.logger ?? noopLogger;
  }

  /** Add/replace the meeting-detection card. `onAutoDismiss` runs on timeout. */
  upsertMeetingDetected(
    p: { promptId: string; sourceName: string | null; sourceBundleId: string | null },
    opts: { autoDismissMs: number; onAutoDismiss: () => void },
  ): void {
    this.set(`md:${p.promptId}`, {
      kind: 'meeting_detected',
      id: `md:${p.promptId}`,
      promptId: p.promptId,
      sourceName: p.sourceName,
      sourceBundleId: p.sourceBundleId,
    }, opts);
  }

  /** Add/replace a calendar reminder card. */
  upsertCalendarReminder(
    p: {
      eventId: string;
      title: string;
      startMs: number;
      endMs: number;
      meetUrl: string | null;
      platform: NotifyMeetingPlatform | null;
    },
    opts: { autoDismissMs: number; onAutoDismiss: () => void },
  ): void {
    this.set(`cal:${p.eventId}`, {
      kind: 'calendar_reminder',
      id: `cal:${p.eventId}`,
      eventId: p.eventId,
      title: p.title,
      startMs: p.startMs,
      endMs: p.endMs,
      meetUrl: p.meetUrl,
      platform: p.platform,
    }, opts);
  }

  /** Remove a meeting-detection card by promptId (explicit accept/dismiss). */
  removeMeetingByPromptId(promptId: string): void {
    this.remove(`md:${promptId}`);
  }

  /** Remove a calendar card by eventId (explicit join/dismiss or cancellation). */
  removeCalendarByEventId(eventId: string): void {
    this.remove(`cal:${eventId}`);
  }

  /**
   * The resolved meeting URL for a live calendar card, or null. Read from the
   * card (not the DB) so a "Join" click during the post-start grace still works
   * even after the sync ticker has pruned the past event from the cache.
   */
  getCalendarMeetUrl(eventId: string): string | null {
    const entry = this.entries.get(`cal:${eventId}`);
    return entry && entry.card.kind === 'calendar_reminder' ? entry.card.meetUrl : null;
  }

  /** Drop every calendar reminder card (e.g. the feature was disabled). */
  clearCalendarCards(): void {
    let changed = false;
    for (const [id, entry] of [...this.entries]) {
      if (entry.card.kind === 'calendar_reminder') {
        if (entry.timer) clearTimeout(entry.timer);
        this.entries.delete(id);
        changed = true;
      }
    }
    if (changed) this.render();
  }

  /**
   * Drop every card (meeting-detection + calendar) and hide the window. Used
   * when the notifications master switch is turned off — kills any banner
   * that's currently on screen immediately.
   */
  clearAll(): void {
    if (this.entries.size === 0) return;
    for (const entry of this.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.entries.clear();
    this.render();
  }

  /** Re-send the current snapshot (e.g. after the renderer reloads). */
  rebroadcast(): void {
    this.render();
  }

  // ─── Internals ───────────────────────────────────────────────────────────

  private set(id: string, card: NotifyCard, opts: { autoDismissMs: number; onAutoDismiss: () => void }): void {
    const prev = this.entries.get(id);
    if (prev?.timer) clearTimeout(prev.timer);
    const delay = Math.max(0, opts.autoDismissMs);
    const timer = setTimeout(() => {
      const e = this.entries.get(id);
      this.entries.delete(id);
      this.render();
      // Fire the caller's expiry hook AFTER state is consistent.
      try {
        e?.onAutoDismiss();
      } catch (err) {
        this.logger.warn('notification auto-dismiss hook threw', {
          id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }, delay);
    this.entries.set(id, { card, timer, onAutoDismiss: opts.onAutoDismiss });
    this.render();
  }

  private remove(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.entries.delete(id);
    this.render();
  }

  /** Order by priority, cap to the visible max, broadcast + size the window. */
  private render(): void {
    const all = [...this.entries.values()].map((e) => e.card);
    all.sort((a, b) => {
      // meeting-detection always outranks calendar reminders.
      if (a.kind !== b.kind) return a.kind === 'meeting_detected' ? -1 : 1;
      if (a.kind === 'calendar_reminder' && b.kind === 'calendar_reminder') {
        return a.startMs - b.startMs; // soonest first
      }
      return 0;
    });

    const visible = all.slice(0, MAX_VISIBLE_CARDS);
    if (all.length > visible.length) {
      this.logger.info('notification stack capped', {
        total: all.length,
        shown: visible.length,
        dropped: all.length - visible.length,
      });
    }

    try {
      this.deps.bridge.broadcast(this.deps.window.webContents(), PUSH.NOTIFICATIONS_STATE, {
        cards: visible,
      });
    } catch (err) {
      this.logger.warn('notification broadcast failed', {
        message: err instanceof Error ? err.message : String(err),
      });
    }

    if (visible.length === 0) {
      this.deps.window.hide();
    } else {
      this.deps.window.showWithHeight(notificationWindowHeight(visible.length));
    }
  }
}

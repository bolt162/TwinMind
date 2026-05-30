/**
 * NotifyApp — the in-app notification stack.
 *
 * Renders the card snapshot pushed by main's NotificationCenter
 * (PUSH.NOTIFICATIONS_STATE) as a vertical, top-right stack. Two card types
 * coexist: meeting-detection prompts and calendar reminders. This component is
 * a pure presenter — main owns all card lifecycle (add/remove/auto-dismiss);
 * the cards just route the user's choice back over IPC.
 *
 * The window itself is positioned + sized + shown/hidden by main
 * (`NotificationWindow` / `NotificationCenter`). When the snapshot is empty we
 * render nothing (the window is transparent and main hides it).
 */

import { useEffect, useState } from 'react';
import type { NotifyCard } from '@ipc/channels';
import { MeetingDetectedCard } from './cards/MeetingDetectedCard';
import { CalendarReminderCard } from './cards/CalendarReminderCard';

export function NotifyApp() {
  const [cards, setCards] = useState<ReadonlyArray<NotifyCard>>([]);

  useEffect(() => {
    const unsub = window.electronAPI.on.notificationsState((e) => {
      setCards(e.cards);
    });
    return () => unsub();
  }, []);

  if (cards.length === 0) return null;

  // p-3 / gap-2 mirror STACK_PAD_PX / CARD_GAP_PX so the window (sized by main)
  // frames the stack exactly and the hover-X overflow stays inside the pad.
  // Inter is scoped here rather than globally (HUD/main keep the system font).
  return (
    <div
      className="flex h-full w-full flex-col items-end gap-2 p-3"
      style={{ fontFamily: "'Inter', system-ui, -apple-system, sans-serif" }}
    >
      {cards.map((card) =>
        card.kind === 'meeting_detected' ? (
          <MeetingDetectedCard key={card.id} card={card} />
        ) : (
          <CalendarReminderCard key={card.id} card={card} />
        ),
      )}
    </div>
  );
}

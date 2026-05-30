/**
 * CalendarReminderCard — "upcoming meeting" toast for a calendar event
 * (Figma nodes 161:26 idle / 161:5 hover).
 *
 * Title = event title, subtitle = the start–end time range ("5:30PM - 6:00PM").
 * The white pill (Google Meet mark + "Join Meeting" / "& open TwinMind") routes
 * to `calendar.join` — main opens the link and gated-starts a recording. The
 * pill only renders when the event has a resolved meeting URL; link-less events
 * still show as a reminder. Dismiss is the hover-reveal "X" on the shell.
 *
 * Pure presenter: lifecycle (the post-start grace auto-dismiss) is owned by
 * main's NotificationCenter.
 */

import { useState } from 'react';
import type { NotifyCard } from '@ipc/channels';
import { NotificationCardShell, PillButton } from './NotificationCardShell';
import { GoogleMeetIcon } from './icons';

type CalendarCard = Extract<NotifyCard, { kind: 'calendar_reminder' }>;

/** Format a start–end span as "5:30PM - 6:00PM" in the user's local time. */
function formatTimeRange(startMs: number, endMs: number): string {
  const fmt = (ms: number) =>
    new Date(ms)
      .toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      .replace(/\s/g, '')
      .toUpperCase();
  // Guard against a missing/zero end: show just the start time.
  if (!endMs || endMs <= startMs) return fmt(startMs);
  return `${fmt(startMs)} - ${fmt(endMs)}`;
}

export function CalendarReminderCard({ card }: { card: CalendarCard }) {
  const [busy, setBusy] = useState(false);

  const onJoin = () => {
    if (busy) return;
    setBusy(true);
    void window.electronAPI.calendar.join({ eventId: card.eventId }).catch(() => {});
  };
  const onDismiss = () => {
    if (busy) return;
    setBusy(true);
    void window.electronAPI.calendar.dismiss({ eventId: card.eventId }).catch(() => {});
  };

  return (
    <NotificationCardShell
      title={card.title || 'Upcoming meeting'}
      subtitle={formatTimeRange(card.startMs, card.endMs)}
      onDismiss={onDismiss}
      rootTestId="calendar-notification-card"
      dismissTestId="calendar-notification-dismiss"
      action={
        card.meetUrl ? (
          <PillButton onClick={onJoin} disabled={busy} testId="calendar-notification-join">
            <GoogleMeetIcon className="h-8 w-8 shrink-0" />
            <span className="flex shrink-0 flex-col items-start whitespace-nowrap text-left">
              <span className="text-[14px] font-semibold leading-tight text-[#0B4F75]">Join Meeting</span>
              <span className="text-[12px] font-medium leading-tight text-[#727588]">&amp; open TwinMind</span>
            </span>
          </PillButton>
        ) : null
      }
    />
  );
}

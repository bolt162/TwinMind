/**
 * MeetingDetectedCard — the "Meeting detected" toast (Figma node 180:66).
 *
 * Title "Meeting detected", subtitle = the capturing app ("Chrome"), and a
 * white pill with the TwinMind mark + "Capture Notes" that starts a meeting.
 * Dismiss is the hover-reveal "X" on the shared shell.
 *
 * Pure presenter: the card's lifecycle (60s auto-dismiss) is owned by main's
 * NotificationCenter. The buttons just route the user's choice back via
 * `meeting.accept` / `meeting.dismiss`; main removes the card on either.
 */

import { useState } from 'react';
import type { NotifyCard } from '@ipc/channels';
import { NotificationCardShell, PillButton } from './NotificationCardShell';
import { TwinMindMarkIcon } from './icons';

type MeetingCard = Extract<NotifyCard, { kind: 'meeting_detected' }>;

/**
 * Prettify known apps whose `localizedName` reads awkwardly (Zoom's is
 * "zoom.us"). Anything not here falls back to the OS-provided name.
 */
const PLATFORM_NAMES: Record<string, string> = {
  'us.zoom.xos': 'Zoom',
  'com.google.Chrome': 'Chrome',
  'com.google.Chrome.beta': 'Chrome',
  'com.microsoft.edgemac': 'Edge',
  'com.apple.Safari': 'Safari',
  'company.thebrowser.Browser': 'Arc',
  'com.microsoft.teams': 'Microsoft Teams',
  'com.microsoft.teams2': 'Microsoft Teams',
  'com.tinyspeck.slackmacgap': 'Slack',
  'com.hnc.Discord': 'Discord',
  'com.apple.FaceTime': 'FaceTime',
  'com.cisco.webexmeetingsapp': 'Webex',
};

function platformLabel(c: MeetingCard): string | null {
  if (c.sourceBundleId && PLATFORM_NAMES[c.sourceBundleId]) return PLATFORM_NAMES[c.sourceBundleId]!;
  return c.sourceName ?? null;
}

export function MeetingDetectedCard({ card }: { card: MeetingCard }) {
  const [busy, setBusy] = useState(false);

  const onStart = () => {
    if (busy) return;
    setBusy(true);
    void window.electronAPI.meeting.accept({ promptId: card.promptId }).catch(() => {});
  };
  const onDismiss = () => {
    if (busy) return;
    setBusy(true);
    void window.electronAPI.meeting.dismiss({ promptId: card.promptId, reason: 'dismissed' }).catch(() => {});
  };

  return (
    <NotificationCardShell
      title="Meeting detected"
      subtitle={platformLabel(card) ?? 'Unknown app'}
      onDismiss={onDismiss}
      rootTestId="meeting-notification-card"
      dismissTestId="meeting-notification-dismiss"
      action={
        <PillButton onClick={onStart} disabled={busy} testId="meeting-notification-start">
          <TwinMindMarkIcon className="h-6 w-6 shrink-0" />
          <span className="text-[14px] font-semibold leading-tight text-[#0B4F75]">Capture Notes</span>
        </PillButton>
      }
    />
  );
}

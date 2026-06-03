/**
 * SettingsPage — read + write app settings via IPC (Figma light design).
 *
 * Mirrors `AppSettings` from SettingsStore but works against the
 * structurally-typed payload that crosses IPC. Saves on every change; no
 * explicit Save button. Each section is a white card on the app gradient.
 */

import { useEffect, useState } from 'react';
import {
  Mic,
  Accessibility as AccessibilityIcon,
  Bell,
  LogOut,
  RefreshCw,
  ChevronDown,
} from 'lucide-react';
import { AudioBars } from '@/components/icons/audio-bars';
import { useSettings } from '../hooks/useSettings';
import { useUpdateState, type InstallBlockReason } from '../hooks/useUpdateState';
import { cn } from './cn';
import { HotkeyCaptureField } from './HotkeyCaptureField';
import { DictationPromptField } from './DictationPromptField';
import { FN_ONLY_HOTKEY, formatHotkey, type Hotkey } from '@core/hotkey/HotkeyTypes';
import { AlertModal } from './AlertModal';
import { Card } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { IconTile } from '@/components/ui/icon-tile';
import { track } from '@/lib/analytics';

export function SettingsPage() {
  const { settings, loading, save } = useSettings();
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    if (settings) setDraft(settings);
  }, [settings]);

  // One view event per mount.
  useEffect(() => {
    track('settings_viewed');
  }, []);

  if (loading || !draft) {
    return <div className="text-sm text-muted-foreground">Loading settings…</div>;
  }

  // Save helper: merges + saves through IPC. The settings object is opaque
  // at the renderer level; we mutate by path.
  const setPath = async (path: string, value: unknown) => {
    const next = structuredClone(draft);
    let cursor: Record<string, unknown> = next as Record<string, unknown>;
    const parts = path.split('.');
    for (let i = 0; i < parts.length - 1; i++) {
      const k = parts[i]!;
      if (typeof cursor[k] !== 'object' || cursor[k] === null) cursor[k] = {};
      cursor = cursor[k] as Record<string, unknown>;
    }
    cursor[parts[parts.length - 1]!] = value;
    setDraft(next);
    await save(next as Parameters<typeof save>[0]);
  };

  const recording = (draft.recording ?? {}) as Record<string, unknown>;
  const meeting = (draft.meetingDetection ?? {}) as Record<string, unknown>;
  const hotkeys = (draft.hotkeys ?? {}) as Record<string, unknown>;
  const dictation = (draft.dictation ?? {}) as Record<string, unknown>;
  const notifications = (draft.notifications ?? {}) as Record<string, unknown>;

  // Live hotkey labels woven into the Hotkey-tile descriptions. Dictation's
  // null means Fn (Globe); the meeting field shows "None" when unset.
  const primaryHotkey = (hotkeys.primary as Hotkey | null) ?? null;
  const meetingHotkey = (hotkeys.meeting as Hotkey | null) ?? null;
  const dictationLabel = primaryHotkey ? formatHotkey(primaryHotkey) : 'Fn';
  const meetingLabel = meetingHotkey ? formatHotkey(meetingHotkey) : 'None';

  return (
    <div className="flex flex-col gap-[26px] pb-2">
      <Section title="Account">
        <AccountCard />
      </Section>

      <Section title="Permissions">
        <PermissionsCard
          notificationsEnabled={Boolean(notifications.enabled ?? true)}
          onToggleNotifications={(v) => setPath('notifications.enabled', v)}
        />
      </Section>

      <Section title="Meeting auto-detection">
        <ToggleRow
          testId="settings-meeting-detect-enabled"
          label="Detect when another app opens the mic"
          checked={Boolean(meeting.enabled ?? true)}
          onChange={(v) => setPath('meetingDetection.enabled', v)}
        />
        <ToggleRow
          testId="settings-meeting-detect-autostart"
          label="Auto-start recording on detection (no prompt)"
          checked={Boolean(meeting.autoStart ?? false)}
          onChange={(v) => setPath('meetingDetection.autoStart', v)}
        />
      </Section>

      <Section title="Recording">
        <InputDeviceField
          value={(recording.inputDeviceId as string | null) ?? null}
          onChange={(v) => setPath('recording.inputDeviceId', v)}
        />
      </Section>

      <Section title="Floating button">
        <FloatingButtonToggle />
      </Section>

      {/* Hotkeys is a bare section (no card); each binding is its own tile. */}
      <div className="flex flex-col gap-3">
        <h2 className="text-base font-semibold text-primary">Hotkeys</h2>
        <HotkeyTile
          title="Dictation"
          description={`Hold ${dictationLabel} key for short dictation, double tap for hands free mode`}
          field={
            <HotkeyCaptureField
              value={(hotkeys.primary as Hotkey | null) ?? null}
              onChange={(v) => setPath('hotkeys.primary', v)}
              testId="settings-hotkey-dictation"
              conflictWith={(hotkeys.meeting as Hotkey | null) ?? null}
              conflictRole="capture notes"
            />
          }
        />
        <HotkeyTile
          title="Capture notes (meeting)"
          description={`Double-tap ${meetingLabel} key to start capturing, single-tap to stop`}
          field={
            <HotkeyCaptureField
              value={(hotkeys.meeting as Hotkey | null) ?? null}
              onChange={(v) => setPath('hotkeys.meeting', v)}
              emptyLabel="None"
              testId="settings-hotkey-meeting"
              conflictWith={(hotkeys.primary as Hotkey | null) ?? FN_ONLY_HOTKEY}
              conflictRole="dictation"
            />
          }
        />
      </div>

      <Section title="Personalize your Dictation">
        <span className="text-sm font-medium text-[#26283B]">
          Customize how your dictation is cleaned up
        </span>
        <DictationPromptField
          value={(dictation.customPrompt as string | null) ?? null}
          onApply={(v) => {
            track('dictation_prompt_applied');
            void setPath('dictation.customPrompt', v);
          }}
        />
        <HelperText>
          This instruction is applied to your dictation transcripts (filler removal, punctuation,
          casing, light formatting). Edit it, then press Apply. Clear it and Apply to restore the
          default. Affects dictation only — meetings are unchanged.
        </HelperText>
      </Section>

      <Section title="Updates">
        <UpdatesCard />
      </Section>

      <Section title="Help">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-medium text-[#26283B]">Report a bug</span>
          <OutlineButton
            onClick={() => {
              track('report_bug_clicked');
              void window.electronAPI.main.openDiscord().catch(() => {});
            }}
          >
            Report on Discord
          </OutlineButton>
        </div>
      </Section>

      <DangerZone />
    </div>
  );
}

/** White section card with an H2 heading. Danger Zone overrides the title color. */
function Section({
  title,
  titleClassName,
  children,
}: {
  title: string;
  titleClassName?: string;
  children: React.ReactNode;
}) {
  return (
    <Card className="flex flex-col gap-3 border-0 shadow-[0_1px_2px_rgba(11,79,117,0.04)]">
      <h2 className={cn('text-base font-semibold text-primary', titleClassName)}>{title}</h2>
      <div className="flex flex-col gap-3">{children}</div>
    </Card>
  );
}

function HelperText({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-[#727588]">{children}</p>;
}

/** Small outline pill button (Figma: rounded-20, white, faint primary border). */
function OutlineButton({
  onClick,
  disabled,
  title,
  testId,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  testId?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      data-testid={testId}
      className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[20px] border border-primary/20 bg-card px-3 py-2 text-xs font-medium text-primary transition-colors hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-40"
    >
      {children}
    </button>
  );
}

/** Label + Switch row. */
function ToggleRow({
  label,
  checked,
  onChange,
  testId,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  testId?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-sm font-medium text-[#26283B]">{label}</span>
      <Switch checked={checked} onCheckedChange={onChange} data-testid={testId} aria-label={label} />
    </div>
  );
}

/** One hotkey binding tile (Figma keycap card): title + desc on the left, the
 *  capture field on the right. */
function HotkeyTile({
  title,
  description,
  field,
}: {
  title: string;
  description: string;
  field: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-4 rounded-2xl border border-card-border bg-card p-4 shadow-[4px_4px_32px_rgba(128,115,107,0.12)]">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="text-base font-semibold text-foreground">{title}</span>
        <span className="text-xs text-[#727588]">{description}</span>
      </div>
      {field}
    </div>
  );
}

/**
 * UpdatesCard — current version + manual "Check for updates" + status line.
 */
function UpdatesCard() {
  const { state, installBlocked, blockReason } = useUpdateState();
  const [busy, setBusy] = useState(false);

  const onCheck = async () => {
    track('check_for_updates_clicked');
    setBusy(true);
    try {
      await window.electronAPI.update.checkNow();
    } finally {
      setBusy(false);
    }
  };

  const onInstall = async () => {
    setBusy(true);
    try {
      await window.electronAPI.update.quitAndInstall();
    } finally {
      setBusy(false);
    }
  };

  if (!state) {
    return <p className="text-xs text-[#727588]">Loading…</p>;
  }

  const isReady = state.phase === 'ready';
  const checkDisabled =
    state.disabled || busy || state.phase === 'checking' || state.phase === 'downloading';
  const installTitle =
    blockReason === 'recording'
      ? 'Stop your recording, then click to install.'
      : blockReason === 'processing'
        ? 'Wait for transcription to finish, then click to install.'
        : undefined;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium text-[#26283B]">TwinMind {state.currentVersion}</p>
          <UpdateStatusLine state={state} blockReason={blockReason} />
        </div>
        {isReady ? (
          <button
            type="button"
            onClick={() => void onInstall()}
            disabled={busy || installBlocked}
            className="inline-flex shrink-0 items-center rounded-[20px] bg-primary px-3 py-2 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-40"
            title={installTitle}
          >
            {busy ? 'Restarting…' : 'Restart & Update'}
          </button>
        ) : (
          <OutlineButton
            onClick={() => void onCheck()}
            disabled={checkDisabled}
            title={state.disabled ? 'Updates are disabled in development builds' : undefined}
          >
            Check for updates
          </OutlineButton>
        )}
      </div>
      {state.phase === 'downloading' && state.progressPercent !== null && (
        <div className="h-1 w-full overflow-hidden rounded-full bg-secondary">
          <div
            className="h-full bg-primary transition-all"
            style={{ width: `${state.progressPercent}%` }}
          />
        </div>
      )}
    </div>
  );
}

function UpdateStatusLine({
  state,
  blockReason,
}: {
  state: Awaited<ReturnType<typeof window.electronAPI.update.getState>>;
  blockReason: InstallBlockReason;
}) {
  if (state.disabled) {
    return (
      <p className="text-xs text-[#727588]">
        Updates are disabled in this build (development or non-macOS).
      </p>
    );
  }
  switch (state.phase) {
    case 'idle':
      return <p className="text-xs text-[#727588]">You're on the latest version.</p>;
    case 'checking':
      return <p className="text-xs text-[#727588]">Checking for updates…</p>;
    case 'available':
      return (
        <p className="text-xs text-[#727588]">Update available: {state.version} — downloading…</p>
      );
    case 'downloading':
      return (
        <p className="text-xs text-[#727588]">
          Downloading {state.version}…
          {state.progressPercent !== null ? ` ${state.progressPercent}%` : ''}
        </p>
      );
    case 'ready':
      return (
        <p className="text-xs font-medium text-toggle-on">
          {blockReason === 'recording'
            ? `${state.version} is ready — finish your recording first.`
            : blockReason === 'processing'
              ? `${state.version} is ready — wait for transcription to finish.`
              : `${state.version} is ready to install.`}
        </p>
      );
    case 'error':
      return <p className="text-xs text-[#727588]">You're on the latest version.</p>;
  }
}

/**
 * Danger zone: deletes every session, chunk, transcript, recording, and stored
 * secret. Settings.json is left alone. Two-step confirmation: a red button to
 * arm, then a typed "delete" string to confirm.
 */
function DangerZone() {
  const [armed, setArmed] = useState(false);
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const wipe = async () => {
    setBusy(true);
    setError(null);
    try {
      track('delete_all_data_clicked');
      await window.electronAPI.data.deleteEverything();
      setDone(true);
      setArmed(false);
      setConfirm('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="flex flex-col gap-3 border-0 shadow-[0_1px_2px_rgba(11,79,117,0.04)]">
      <h2 className="text-base font-semibold text-[#CB0000]">Danger Zone</h2>
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-medium text-[#26283B]">
          Delete all sessions, transcripts, audio files, and stored secrets. Settings are kept.
        </p>
        {!armed && (
          <button
            type="button"
            onClick={() => setArmed(true)}
            className="inline-flex shrink-0 items-center rounded-full bg-[#DF4132] px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-[#c8392b]"
          >
            Delete all data
          </button>
        )}
      </div>
      {armed && (
        <div className="flex flex-col gap-2 rounded-xl border border-[#DF4132]/30 bg-[#DF4132]/5 p-3">
          <span className="block text-xs text-[#727588]">
            Type <code className="font-mono text-[#CB0000]">delete</code> to confirm:
          </span>
          <div className="flex items-center gap-2">
            <input
              // biome-ignore lint/a11y/noAutofocus: intentional — focus the confirm field the moment the destructive flow is armed.
              autoFocus
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              className="w-40 rounded-md border border-border bg-card px-2 py-1 text-sm text-foreground outline-none focus:border-ring"
              placeholder="delete"
            />
            <button
              type="button"
              onClick={() => void wipe()}
              disabled={busy || confirm !== 'delete'}
              className="inline-flex items-center rounded-full bg-[#DF4132] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#c8392b] disabled:opacity-40"
            >
              {busy ? 'Wiping…' : 'Delete everything'}
            </button>
            <button
              type="button"
              onClick={() => {
                setArmed(false);
                setConfirm('');
              }}
              className="text-xs text-[#727588] hover:text-foreground"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && <p className="text-xs text-[#CB0000]">{error}</p>}
      {done && <p className="text-xs font-medium text-toggle-on">Done. Everything deleted.</p>}
    </Card>
  );
}

/**
 * Floating-button show/hide toggle — machine-scoped (GlobalDb), so it reads/
 * writes via the dedicated `hudVisibility` IPC and subscribes to
 * `hudVisibilityChanged`. `checked` = button SHOWN.
 */
function FloatingButtonToggle() {
  const [shown, setShown] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    void window.electronAPI.hudVisibility
      .get()
      .then((r) => {
        if (!cancelled) setShown(!r.hidden);
      })
      .catch(() => {});
    const unsub = window.electronAPI.on.hudVisibilityChanged((e) => {
      if (!cancelled) setShown(!e.hidden);
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  const onChange = (next: boolean) => {
    setShown(next); // optimistic; the broadcast will confirm
    void window.electronAPI.hudVisibility.set({ hidden: !next }).catch(() => {});
  };

  return (
    <>
      <ToggleRow
        testId="settings-floating-button-shown"
        label="Show the floating button"
        checked={shown ?? true}
        onChange={onChange}
      />
      <HelperText>
        The floating pill at the bottom of your screen. Hiding it keeps your hotkeys working — it
        still appears automatically while recording (and for alerts), then hides again when idle.
      </HelperText>
    </>
  );
}

/**
 * Input device picker — `recording_devices.list` IPC + a styled native select
 * (kept native for optgroups + accessibility; the closed pill matches Figma).
 */
function InputDeviceField({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (next: string | null) => void;
}) {
  type DeviceKind = 'built_in' | 'bluetooth' | 'usb' | 'other';
  type DeviceInfo = {
    id: string;
    name: string;
    isDefault: boolean;
    kind: DeviceKind;
  };
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [loading, setLoading] = useState(true);

  const refresh = async () => {
    setLoading(true);
    try {
      const r = await window.electronAPI.recording_devices.list();
      setDevices(r.devices as DeviceInfo[]);
    } finally {
      setLoading(false);
    }
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh is stable for our purposes; enumerate devices once on mount (the Refresh button re-runs it).
  useEffect(() => {
    void refresh();
  }, []);

  const builtIn = devices.filter((d) => d.kind === 'built_in');
  const other = devices.filter((d) => d.kind !== 'built_in');

  const knownIds = new Set(devices.map((d) => d.id));
  const showOrphan = value !== null && !knownIds.has(value);

  const builtInDefault = builtIn[0] ?? null;
  const autoOptionLabel = builtInDefault
    ? `${builtInDefault.name} (recommended)`
    : 'Auto-detect (system default)';

  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm font-medium text-[#26283B]">Input device</span>
      <div className="flex items-center gap-3">
        <div className="relative w-full max-w-[275px]">
          <select
            data-testid="settings-input-device-select"
            value={value ?? ''}
            onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}
            className="h-9 w-full appearance-none truncate rounded-full border border-border bg-card pl-3 pr-9 text-sm font-medium text-primary outline-none focus:ring-2 focus:ring-ring/40"
          >
            <option value="">{autoOptionLabel}</option>
            {builtIn.length > 0 && (
              <optgroup label="Built-in">
                {builtIn.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                    {d.isDefault ? ' (current default)' : ''}
                  </option>
                ))}
              </optgroup>
            )}
            {other.length > 0 && (
              <optgroup label="Other devices">
                {other.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                    {d.isDefault ? ' (current default)' : ''}
                  </option>
                ))}
              </optgroup>
            )}
            {showOrphan && (
              <option key={value ?? ''} value={value ?? ''}>
                Unavailable — {value}
              </option>
            )}
          </select>
          <ChevronDown className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-primary/70" />
        </div>
        <OutlineButton onClick={() => void refresh()} disabled={loading}>
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          Refresh
        </OutlineButton>
      </div>
      <HelperText>
        The recommended option uses your Mac's built-in microphone. Pick a specific device to pin
        it — TwinMind won't switch away even if you change the OS default mid-recording.
      </HelperText>
    </div>
  );
}

// ─── Permissions section ───────────────────────────────────────────────────

type GrantState = 'granted' | 'denied' | 'not_determined' | 'unavailable';

function PermissionsCard({
  notificationsEnabled,
  onToggleNotifications,
}: {
  notificationsEnabled: boolean;
  onToggleNotifications: (next: boolean) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <MicrophoneRow />
      <SystemAudioRow />
      <AccessibilityRow />
      <NotificationsToggleRow enabled={notificationsEnabled} onChange={onToggleNotifications} />
    </div>
  );
}

function NotificationsToggleRow({
  enabled,
  onChange,
}: {
  enabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <PermissionRow
      icon={<Bell className="size-5" />}
      title="Notifications"
      description="Show in-app banners for detected meetings and calendar reminders."
      pill={null}
      actions={
        <Switch
          checked={enabled}
          onCheckedChange={onChange}
          data-testid="settings-notifications-enabled"
          aria-label="Toggle notifications"
        />
      }
    />
  );
}

/** Generic permission row: 48px icon tile, title + description, status pill + action. */
function PermissionRow({
  icon,
  title,
  description,
  pill,
  actions,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  pill: React.ReactNode;
  actions: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-3">
      <IconTile className="size-12 rounded-xl">{icon}</IconTile>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-foreground">{title}</span>
          {pill}
        </div>
        <p className="mt-0.5 text-xs text-[#727588]">{description}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">{actions}</div>
    </div>
  );
}

function StatusPill({ tone, label }: { tone: 'granted' | 'denied' | 'unknown'; label: string }) {
  const classes =
    tone === 'granted'
      ? 'bg-toggle-on/10 text-toggle-on'
      : tone === 'denied'
        ? 'bg-[#CB0000]/10 text-[#CB0000]'
        : 'bg-secondary text-[#727588]';
  return (
    <span
      className={cn(
        'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium uppercase leading-none tracking-wide',
        classes,
      )}
    >
      {label}
    </span>
  );
}

/**
 * Microphone row — full introspection. 2s poll on the live grant state.
 */
function MicrophoneRow() {
  const [grant, setGrant] = useState<GrantState>('not_determined');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const r = await window.electronAPI.permissions.read({ kind: 'mic' });
        if (!cancelled) setGrant(r.grant as GrantState);
      } catch {
        /* ignore transient IPC errors */
      }
    };
    void tick();
    const id = setInterval(tick, 2000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  const onAction = async () => {
    setBusy(true);
    try {
      if (grant === 'not_determined') {
        const r = await window.electronAPI.permissions.requestMic();
        setGrant(r.granted ? 'granted' : 'denied');
      } else if (grant !== 'granted') {
        await window.electronAPI.permissions.openSystemSettings({ kind: 'mic' });
      }
    } finally {
      setBusy(false);
    }
  };

  const pill =
    grant === 'granted' ? (
      <StatusPill tone="granted" label="Allowed" />
    ) : grant === 'not_determined' ? (
      <StatusPill tone="unknown" label="Not asked yet" />
    ) : (
      <StatusPill tone="denied" label="Denied" />
    );

  const actions =
    grant === 'granted' ? null : (
      <OutlineButton onClick={() => void onAction()} disabled={busy}>
        {grant === 'not_determined'
          ? busy
            ? 'Requesting…'
            : 'Allow'
          : busy
            ? 'Opening…'
            : 'Open settings'}
      </OutlineButton>
    );

  return (
    <PermissionRow
      icon={<Mic className="size-5" />}
      title="Microphone"
      description="Required to record your voice."
      pill={pill}
      actions={actions}
    />
  );
}

/** System audio row — TCC introspection, same shape as MicrophoneRow. */
function SystemAudioRow() {
  const [grant, setGrant] = useState<GrantState>('not_determined');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const r = await window.electronAPI.permissions.read({ kind: 'audioCapture' });
        if (!cancelled) setGrant(r.grant as GrantState);
      } catch {
        /* ignore transient IPC errors */
      }
    };
    void tick();
    const id = setInterval(tick, 2000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  const onAction = async () => {
    setBusy(true);
    try {
      if (grant === 'not_determined') {
        const r = await window.electronAPI.permissions.requestAudioCapture();
        setGrant(r.granted ? 'granted' : 'denied');
      } else if (grant !== 'granted') {
        await window.electronAPI.permissions.openSystemSettings({ kind: 'audioCapture' });
      }
    } finally {
      setBusy(false);
    }
  };

  const pill =
    grant === 'granted' ? (
      <StatusPill tone="granted" label="Allowed" />
    ) : grant === 'not_determined' ? (
      <StatusPill tone="unknown" label="Not asked yet" />
    ) : (
      <StatusPill tone="denied" label="Denied" />
    );

  const actions =
    grant === 'granted' ? null : (
      <OutlineButton onClick={() => void onAction()} disabled={busy}>
        {grant === 'not_determined'
          ? busy
            ? 'Requesting…'
            : 'Allow'
          : busy
            ? 'Opening…'
            : 'Open settings'}
      </OutlineButton>
    );

  return (
    <PermissionRow
      icon={<AudioBars className="size-5" />}
      title="System audio capture"
      description="Lets meeting mode hear the other side of a Zoom or Meet call."
      pill={pill}
      actions={actions}
    />
  );
}

/** Accessibility row — push-driven; request opens the prompt + pane in one call. */
function AccessibilityRow() {
  const [granted, setGranted] = useState<boolean>(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void window.electronAPI.permissions
      .read({ kind: 'accessibility' })
      .then((r) => {
        if (alive) setGranted(r.grant === 'granted');
      })
      .catch(() => {});
    const off = window.electronAPI.on.accessibilityLost((e) => {
      if (alive) setGranted(e.granted);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  const onGrant = async () => {
    setBusy(true);
    try {
      await window.electronAPI.permissions.requestAccessibility();
    } finally {
      setBusy(false);
    }
  };

  const pill = granted ? (
    <StatusPill tone="granted" label="Allowed" />
  ) : (
    <StatusPill tone="denied" label="Not granted" />
  );

  const actions = granted ? null : (
    <OutlineButton onClick={() => void onGrant()} disabled={busy}>
      {busy ? 'Opening…' : 'Grant'}
    </OutlineButton>
  );

  return (
    <PermissionRow
      icon={<AccessibilityIcon className="size-5" />}
      title="Accessibility"
      description="Required for Fn dictation, custom hotkeys, and auto-paste."
      pill={pill}
      actions={actions}
    />
  );
}

/**
 * AccountCard — signed-in user + Sign Out. Auth arrives via AUTH_STATE_CHANGED.
 */
function AccountCard() {
  const [user, setUser] = useState<{
    id: string;
    email: string;
    name: string | null;
    photoUrl: string | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showRecordingBlock, setShowRecordingBlock] = useState(false);

  useEffect(() => {
    void window.electronAPI.auth.getState().then((s) => setUser(s.user));
    const unsub = window.electronAPI.on.authStateChanged((s) => setUser(s.user));
    return () => unsub();
  }, []);

  if (!user) {
    return <p className="text-sm text-muted-foreground">Not signed in.</p>;
  }

  const handleSignOut = async () => {
    setBusy(true);
    setError(null);
    try {
      track('sign_out_clicked');
      const r = await window.electronAPI.auth.signOut();
      if (!r.ok && r.error === 'recording_active') {
        setShowRecordingBlock(true);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="flex items-center gap-3">
        {user.photoUrl ? (
          <img
            src={user.photoUrl}
            alt=""
            referrerPolicy="no-referrer"
            className="size-[46px] rounded-full border border-border object-cover"
          />
        ) : (
          <div className="flex size-[46px] items-center justify-center rounded-full border border-border bg-[#EEF7FB] text-sm font-medium text-primary">
            {(user.email[0] ?? '?').toUpperCase()}
          </div>
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="truncate text-sm font-medium text-foreground">
            {user.name ?? user.email}
          </div>
          {user.name ? <div className="truncate text-sm text-[#727588]">{user.email}</div> : null}
          {error ? <div className="text-xs text-[#CB0000]">{error}</div> : null}
        </div>
        <button
          type="button"
          data-testid="sign-out-button"
          onClick={handleSignOut}
          disabled={busy}
          className="inline-flex shrink-0 items-center gap-1.5 px-1 py-1 text-xs font-semibold text-[#CB0000] transition-opacity hover:opacity-70 disabled:opacity-40"
        >
          <LogOut className="size-3.5" />
          {busy ? 'Signing out…' : 'Sign Out'}
        </button>
      </div>
      {/* Reuse the shared (Radix, a11y-correct) AlertModal for the
          can't-sign-out-mid-recording notice. */}
      <AlertModal
        open={showRecordingBlock}
        title="Recording still in progress"
        message="Please stop the recording before signing out."
        dismissLabel="OK"
        onDismiss={() => setShowRecordingBlock(false)}
      />
    </>
  );
}

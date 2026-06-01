/**
 * SettingsPage — read + write app settings via IPC.
 *
 * Mirrors `AppSettings` from SettingsStore but works against the
 * structurally-typed payload that crosses IPC. Saves on every change (with
 * a small debounce visual via `pendingSave`); no explicit Save button.
 */

import { useEffect, useState } from 'react';
import { Mic, Radio, Accessibility as AccessibilityIcon, Bell } from 'lucide-react';
import { useSettings } from '../hooks/useSettings';
import { useUpdateState, type InstallBlockReason } from '../hooks/useUpdateState';
import { cn } from './cn';
import { HotkeyCaptureField } from './HotkeyCaptureField';
import { DictationPromptField } from './DictationPromptField';
import { FN_ONLY_HOTKEY, type Hotkey } from '@core/hotkey/HotkeyTypes';

export function SettingsPage() {
  const { settings, loading, save } = useSettings();
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    if (settings) setDraft(settings);
  }, [settings]);

  if (loading || !draft) {
    return <div className="text-sm text-zinc-500">Loading settings…</div>;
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

  return (
    <div className="space-y-6">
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
        <Toggle
          testId="settings-meeting-detect-enabled"
          label="Detect when another app opens the mic"
          checked={Boolean(meeting.enabled ?? true)}
          onChange={(v) => setPath('meetingDetection.enabled', v)}
        />
        <Toggle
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

      <Section title="Hotkeys">
        <div className="space-y-1">
          <span className="block text-sm">Dictation hotkey</span>
          <HotkeyCaptureField
            value={(hotkeys.primary as Hotkey | null) ?? null}
            onChange={(v) => setPath('hotkeys.primary', v)}
            testId="settings-hotkey-dictation"
            conflictWith={(hotkeys.meeting as Hotkey | null) ?? null}
            conflictRole="capture notes"
          />
          <span className="block text-xs text-zinc-500">
            Hold = press-to-talk dictation; double-tap = hands-free dictation
            (single-tap to stop). Supports modifier-only (e.g., right ⌥) or
            modifier + key (e.g., ⌘⇧D). Setting a non-Fn hotkey here disables
            the Fn (Globe) key as a built-in dictation shortcut.
          </span>
        </div>
        <div className="space-y-1 pt-2">
          <span className="block text-sm">Capture notes (meeting) hotkey</span>
          <HotkeyCaptureField
            value={(hotkeys.meeting as Hotkey | null) ?? null}
            onChange={(v) => setPath('hotkeys.meeting', v)}
            emptyLabel="None"
            testId="settings-hotkey-meeting"
            conflictWith={(hotkeys.primary as Hotkey | null) ?? FN_ONLY_HOTKEY}
            conflictRole="dictation"
          />
          <span className="block text-xs text-zinc-500">
            Double-tap to start a meeting, single-tap to stop. Default: right ⌥.
            Always active — it only runs while you're not already dictating, and
            can't be the same combo as your dictation hotkey.
          </span>
        </div>
      </Section>

      <Section title="Personalize your Dictation">
        <div className="space-y-1">
          <span className="block text-sm">Customize how your dictation is cleaned up</span>
          <DictationPromptField
            value={(dictation.customPrompt as string | null) ?? null}
            onApply={(v) => setPath('dictation.customPrompt', v)}
          />
          <span className="block text-xs text-zinc-500">
            This instruction is applied to your dictation transcripts (filler
            removal, punctuation, casing, light formatting). Edit it to change
            the style, then press Apply. Clear it and Apply to restore the
            default. Affects dictation only — meetings are unchanged.
          </span>
        </div>
      </Section>

      <Section title="Updates">
        <UpdatesCard />
      </Section>

      <DangerZone />
    </div>
  );
}

/**
 * UpdatesCard — current version + manual "Check for updates" + status line.
 *
 * Reads UpdateService state via IPC: a snapshot at mount, then live pushes on
 * UPDATE_STATE_CHANGED. The button is greyed when the service is disabled
 * (dev build, non-darwin) or while a check / download is in flight.
 *
 * Renderer treats `error` softly: the spec says check failures (404, network)
 * are silent, so we don't pop a banner. Settings shows a muted "Last check
 * failed — will retry" so support / power users can find it.
 */
function UpdatesCard() {
  // Shared with the floating "Update" button — `installBlocked` is true while
  // a recording is capturing OR the just-stopped session is still
  // transcribing/uploading, so the install action stays disabled until the
  // HUD pill is fully idle. Main enforces the same gate as a backstop.
  const { state, installBlocked, blockReason } = useUpdateState();
  const [busy, setBusy] = useState(false);

  const onCheck = async () => {
    setBusy(true);
    try {
      await window.electronAPI.update.checkNow();
    } finally {
      // The state machine transitions through 'checking' → 'idle' / 'available'.
      // We could listen for the next state-change and clear busy then, but
      // the visual feedback is dominated by the status line which reads from
      // `state.phase`. Clearing busy here keeps the button re-clickable if
      // the user wants to retry.
      setBusy(false);
    }
  };

  const onInstall = async () => {
    setBusy(true);
    try {
      // If main refuses (recording_active / not_ready) the process stays put;
      // `installBlocked` reflects the live recording/processing state via the
      // hook, so the disabled copy is already correct.
      await window.electronAPI.update.quitAndInstall();
    } finally {
      setBusy(false);
    }
  };

  if (!state) {
    return <p className="text-xs text-zinc-500">Loading…</p>;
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
    <div className="space-y-3">
      <div className="flex items-baseline justify-between">
        <div>
          <p className="text-sm text-zinc-200">TwinMind {state.currentVersion}</p>
          <UpdateStatusLine state={state} blockReason={blockReason} />
        </div>
        {isReady ? (
          <button
            type="button"
            onClick={() => void onInstall()}
            disabled={busy || installBlocked}
            className="rounded-md bg-emerald-600 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-40"
            title={installTitle}
          >
            {busy ? 'Restarting…' : 'Restart & Update'}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void onCheck()}
            disabled={checkDisabled}
            className="rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1 text-xs text-zinc-100 hover:bg-zinc-700 disabled:opacity-40"
            title={state.disabled ? 'Updates are disabled in development builds' : undefined}
          >
            Check for updates
          </button>
        )}
      </div>
      {state.phase === 'downloading' && state.progressPercent !== null && (
        <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-800">
          <div
            className="h-full bg-emerald-600 transition-all"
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
  // Disabled wins over phase — when disabled, phase is always 'idle' anyway,
  // but the explanatory line is the useful signal for the user.
  if (state.disabled) {
    return (
      <p className="text-xs text-zinc-500">
        Updates are disabled in this build (development or non-macOS).
      </p>
    );
  }
  switch (state.phase) {
    case 'idle':
      return <p className="text-xs text-zinc-400">You're on the latest version.</p>;
    case 'checking':
      return <p className="text-xs text-zinc-400">Checking for updates…</p>;
    case 'available':
      return (
        <p className="text-xs text-zinc-400">
          Update available: {state.version} — downloading…
        </p>
      );
    case 'downloading':
      return (
        <p className="text-xs text-zinc-400">
          Downloading {state.version}…
          {state.progressPercent !== null ? ` ${state.progressPercent}%` : ''}
        </p>
      );
    case 'ready':
      return (
        <p className="text-xs text-emerald-400">
          {blockReason === 'recording'
            ? `${state.version} is ready — finish your recording first.`
            : blockReason === 'processing'
              ? `${state.version} is ready — wait for transcription to finish.`
              : `${state.version} is ready to install.`}
        </p>
      );
    case 'error':
      // Check failures (404, network, etc.) are never surfaced to the user.
      // Show the benign "latest version" line; the failure is logged main-side
      // and the scheduler retries automatically.
      return <p className="text-xs text-zinc-400">You're on the latest version.</p>;
  }
}

/**
 * Danger zone: deletes every session, chunk, transcript, recording, and stored
 * secret. Settings.json is left alone. Two-step confirmation: a button to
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
    <section className="space-y-3 rounded-lg border border-red-900/60 bg-red-950/20 p-4">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-red-300">
        Danger zone
      </h2>
      <p className="text-sm text-zinc-300">
        Delete all sessions, transcripts, audio files, and stored secrets. Settings are kept.
      </p>
      {!armed ? (
        <button
          type="button"
          onClick={() => setArmed(true)}
          className="rounded-md border border-red-700 bg-red-900/40 px-3 py-1.5 text-sm text-red-200 hover:bg-red-900/60"
        >
          Delete all data…
        </button>
      ) : (
        <div className="space-y-2">
          <label className="block text-xs text-zinc-400">
            Type <code className="font-mono text-red-300">delete</code> to confirm:
          </label>
          <div className="flex items-center gap-2">
            <input
              autoFocus
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              className="w-40 rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1 text-sm"
              placeholder="delete"
            />
            <button
              type="button"
              onClick={() => void wipe()}
              disabled={busy || confirm !== 'delete'}
              className="rounded-md bg-red-600 px-3 py-1 text-xs text-white hover:bg-red-500 disabled:opacity-40"
            >
              {busy ? 'Wiping…' : 'Delete everything'}
            </button>
            <button
              type="button"
              onClick={() => {
                setArmed(false);
                setConfirm('');
              }}
              className="text-xs text-zinc-400 hover:text-zinc-200"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && <p className="text-xs text-red-400">{error}</p>}
      {done && <p className="text-xs text-emerald-400">Done. Everything deleted.</p>}
    </section>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-900/30 p-4">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">{title}</h2>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

/**
 * Floating-button show/hide toggle. Unlike the other Settings rows this isn't
 * part of per-user AppSettings — the preference is machine-scoped (it lives in
 * GlobalDb alongside the tray), so it reads/writes via the dedicated
 * `hudVisibility` IPC and subscribes to `hudVisibilityChanged` to stay in sync
 * with the tray-menu checkbox in real time. `checked` = button SHOWN.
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
      .catch(() => {
        /* transient; leave loading until a later push or retry */
      });
    // Live-sync with the tray menu: when the user toggles from the tray, main
    // broadcasts the new value and we mirror it here.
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
    <div className="space-y-1">
      <Toggle
        testId="settings-floating-button-shown"
        label="Show the floating button"
        checked={shown ?? true}
        onChange={onChange}
      />
      <span className="block text-xs text-zinc-500">
        The floating pill at the bottom of your screen. Hiding it keeps your
        hotkeys working — it still appears automatically while recording (and
        for alerts), then hides again when idle.
      </span>
    </div>
  );
}

function Toggle({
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
    <label className="flex items-center justify-between gap-3 text-sm">
      <span>{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        data-testid={testId}
        onClick={() => onChange(!checked)}
        className={cn(
          'relative h-5 w-9 shrink-0 rounded-full transition-colors',
          checked ? 'bg-emerald-600' : 'bg-zinc-700',
        )}
      >
        <span
          className={cn(
            'absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white transition-transform',
            checked && 'translate-x-4',
          )}
        />
      </button>
    </label>
  );
}

/**
 * Input device picker. Calls the new `recording_devices.list` IPC on mount
 * and surfaces a select with "System default" + each CoreAudio input
 * device. Selection persists to `settings.recording.inputDeviceId`; the
 * orchestrator re-reads that on every session start, so changes take
 * effect on the next recording without an app restart.
 *
 * The native enumeration may briefly be empty (addon not loaded, no input
 * devices present) — we still render the "System default" row so the user
 * can at least see what's stored.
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
  useEffect(() => {
    void refresh();
  }, []);

  // Bucket the devices for the optgroup layout. Built-in stays its own
  // group (usually one entry — the Mac's mic); everything else goes under
  // "Other devices" since the user mostly cares about "built-in vs not"
  // when picking.
  const builtIn = devices.filter((d) => d.kind === 'built_in');
  const other = devices.filter((d) => d.kind !== 'built_in');

  // If the saved deviceId is no longer in the device list (unplugged since
  // last session), still show it as "Unavailable — <id>" so the user knows
  // why their input behavior changed.
  const knownIds = new Set(devices.map((d) => d.id));
  const showOrphan = value !== null && !knownIds.has(value);

  // First built-in mic (usually only one) — used to label the "auto"
  // option meaningfully. When the user has no pinned device, the runtime
  // resolver in main resolves to this mic's id at session start.
  const builtInDefault = builtIn[0] ?? null;
  const autoOptionLabel = builtInDefault
    ? `${builtInDefault.name} (recommended)`
    : 'Auto-detect (system default)';

  return (
    <label className="block space-y-1">
      <span className="text-sm">Input device</span>
      <div className="flex items-center gap-2">
        <select
          data-testid="settings-input-device-select"
          value={value ?? ''}
          onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}
          // Fixed width + truncate keeps the closed dropdown from auto-resizing
          // to fit the current selection (short names shrink it, long names
          // overflow the row). Chromium honors `truncate` on the closed <select>
          // so long device names render with `…`. The OPEN dropdown list is
          // rendered by the native widget — CSS doesn't apply there, so it
          // shows full names; acceptable trade-off for not building a custom
          // dropdown.
          className="w-72 truncate rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1 text-sm"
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
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          className="rounded-md border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
        >
          {loading ? '…' : 'Refresh'}
        </button>
      </div>
      <span className="block text-xs text-zinc-500">
        The recommended option uses your Mac's built-in microphone. Pick a
        specific device to pin it — TwinMind won't switch away even if you
        change the OS default mid-recording.
      </span>
    </label>
  );
}

// ─── Permissions section ───────────────────────────────────────────────────
//
// Lets the user re-grant any macOS TCC permission they previously denied or
// skipped during onboarding. macOS does not let us programmatically revoke
// or toggle a grant — the user always has to flip the switch in System
// Settings — but we CAN:
//   - Fire the OS request dialog when the state is `not_determined`.
//   - Deep-link to the matching Privacy & Security pane on `denied` so the
//     user has a one-click path to the toggle that matters.
//
// Per-permission caveats:
//   - Mic: real introspection via `permissions.read({kind:'mic'})`. 2s poll
//     while the page is mounted catches outside-the-app changes.
//   - Accessibility: API conflates `denied` and `not_determined` into "not
//     trusted". The global AccessibilityWatcher already polls; we subscribe
//     to its `PUSH.ACCESSIBILITY_LOST` push for live updates here.
//   - System audio: real introspection via TCC.framework's TCCAccessPreflight
//     against kTCCServiceAudioCapture (wired through the native addon).
//     Same 2s poll pattern as mic — a revoke via System Settings is reflected
//     within one tick.
//
// Notifications are NOT a macOS permission for TwinMind — it uses its own
// in-app notifications (the top-right banners: meeting detection + calendar
// reminders). The row below is therefore a simple on/off app-setting toggle,
// not an OS-permission row.

type GrantState = 'granted' | 'denied' | 'not_determined' | 'unavailable';

function PermissionsCard({
  notificationsEnabled,
  onToggleNotifications,
}: {
  notificationsEnabled: boolean;
  onToggleNotifications: (next: boolean) => void;
}) {
  return (
    <div className="space-y-3">
      <MicrophoneRow />
      <SystemAudioRow />
      <AccessibilityRow />
      <NotificationsToggleRow
        enabled={notificationsEnabled}
        onChange={onToggleNotifications}
      />
    </div>
  );
}

/**
 * Notifications row — a plain on/off toggle, not an OS permission. Controls
 * `settings.notifications.enabled`, the master switch for ALL of TwinMind's
 * in-app banners (meeting detection + calendar reminders). Off → no banner is
 * shown and any banner currently on screen is cleared; on → banners show again
 * (a still-pending calendar reminder re-surfaces). Uses the same switch styling
 * as the Meeting-auto-detection toggles.
 */
function NotificationsToggleRow({
  enabled,
  onChange,
}: {
  enabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <PermissionRow
      icon={<Bell className="h-4 w-4" />}
      title="Notifications"
      description="Show in-app banners for detected meetings and calendar reminders."
      pill={null}
      actions={
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label="Toggle notifications"
          data-testid="settings-notifications-enabled"
          onClick={() => onChange(!enabled)}
          className={cn(
            'relative h-5 w-9 shrink-0 rounded-full transition-colors',
            enabled ? 'bg-emerald-600' : 'bg-zinc-700',
          )}
        >
          <span
            className={cn(
              'absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white transition-transform',
              enabled && 'translate-x-4',
            )}
          />
        </button>
      }
    />
  );
}

/**
 * Generic row container: icon column, title + description text column,
 * status pill, action button column. Used by all three rows so the
 * visual rhythm matches even though the action logic per row differs.
 */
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
    <div className="flex items-start gap-3 rounded-lg border border-zinc-800 bg-zinc-950 p-3">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-zinc-100">{title}</span>
          {pill}
        </div>
        <p className="mt-0.5 text-xs text-zinc-500">{description}</p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1.5">{actions}</div>
    </div>
  );
}

function StatusPill({ tone, label }: { tone: 'granted' | 'denied' | 'unknown'; label: string }) {
  const classes =
    tone === 'granted'
      ? 'border-emerald-700/60 bg-emerald-900/30 text-emerald-300'
      : tone === 'denied'
        ? 'border-red-800/70 bg-red-900/30 text-red-300'
        : 'border-zinc-700 bg-zinc-800/60 text-zinc-300';
  return (
    <span
      className={cn(
        'shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium leading-none uppercase tracking-wide',
        classes,
      )}
    >
      {label}
    </span>
  );
}

function PrimaryActionButton({
  onClick,
  busy,
  children,
}: {
  onClick: () => void;
  busy?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className="rounded-md border border-amber-700/70 bg-amber-900/40 px-3 py-1 text-xs font-medium text-amber-100 hover:bg-amber-900/60 disabled:opacity-40"
    >
      {children}
    </button>
  );
}

/**
 * Microphone row — full introspection. 2s poll on the live grant state.
 * Action branches `not_determined` → request, `denied`/`unavailable` →
 * open settings. Same logic that lives in the HUD's mic-permission banner
 * and in onboarding's MicStep — kept consistent so users see the same
 * vocabulary everywhere ("Allow" for a new prompt, "Open settings" for
 * a fix-it-yourself flow).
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
      <PrimaryActionButton onClick={() => void onAction()} busy={busy}>
        {grant === 'not_determined'
          ? busy
            ? 'Requesting…'
            : 'Allow'
          : busy
            ? 'Opening…'
            : 'Open settings'}
      </PrimaryActionButton>
    );

  return (
    <PermissionRow
      icon={<Mic className="h-4 w-4" />}
      title="Microphone"
      description="Required to record your voice."
      pill={pill}
      actions={actions}
    />
  );
}

/**
 * System audio row — introspection via TCC.framework's TCCAccessPreflight on
 * kTCCServiceAudioCapture, called through the native addon. Behaves exactly
 * like MicrophoneRow: 2s poll for live updates, action button branches by
 * grant state. The poll is side-effect-free (no audio tap is opened), so it
 * is safe to run while a meeting is recording.
 */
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
      <PrimaryActionButton onClick={() => void onAction()} busy={busy}>
        {grant === 'not_determined'
          ? busy
            ? 'Requesting…'
            : 'Allow'
          : busy
            ? 'Opening…'
            : 'Open settings'}
      </PrimaryActionButton>
    );

  return (
    <PermissionRow
      icon={<Radio className="h-4 w-4" />}
      title="System audio capture"
      description="Lets meeting mode hear the other side of a Zoom or Meet call."
      pill={pill}
      actions={actions}
    />
  );
}

/**
 * Accessibility row — the macOS API conflates `denied` and `not_determined`
 * (`isTrustedAccessibilityClient(false)` returns true/false only). So the
 * "Not granted" pill covers both. The primary action calls
 * `requestAccessibility`, which on macOS surfaces the system prompt AND
 * opens the Privacy → Accessibility pane in one call — works regardless of
 * the underlying state.
 *
 * Live updates come from the global AccessibilityWatcher push (no extra
 * polling here; the watcher already polls every 1.5s and broadcasts
 * transitions via PUSH.ACCESSIBILITY_LOST).
 */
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
      // requestAccessibility(true) → surfaces the prompt AND opens the
      // Privacy → Accessibility pane in one shot. The user flips the
      // toggle and the watcher push above flips us to granted.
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
    <PrimaryActionButton onClick={() => void onGrant()} busy={busy}>
      {busy ? 'Opening…' : 'Grant'}
    </PrimaryActionButton>
  );

  return (
    <PermissionRow
      icon={<AccessibilityIcon className="h-4 w-4" />}
      title="Accessibility"
      description="Required for Fn dictation, custom hotkeys, and auto-paste."
      pill={pill}
      actions={actions}
    />
  );
}

/**
 * AccountCard — shows the signed-in user + a Sign-out button.
 *
 * The auth state arrives via the AUTH_STATE_CHANGED push so this card stays
 * fresh as tokens rotate. On sign-out, main.ts tears down the per-user
 * ComposedApp; the renderer's App.tsx receives the push and routes to
 * SignInScreen, so this component never has to render an "I just signed
 * out" state — it gets unmounted with the SettingsPage.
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
  /**
   * Shown when main refuses sign-out because a recording is active. Closes
   * on backdrop click; re-opens automatically the next time the user clicks
   * Sign out while still recording, so there's no race-condition where a
   * fast clicker dismisses-and-presses past the guard.
   */
  const [showRecordingBlock, setShowRecordingBlock] = useState(false);

  useEffect(() => {
    void window.electronAPI.auth.getState().then((s) => setUser(s.user));
    const unsub = window.electronAPI.on.authStateChanged((s) => setUser(s.user));
    return () => unsub();
  }, []);

  if (!user) {
    // Settings is only reachable when authed, but renders during sign-out
    // race — fall back gracefully rather than crashing.
    return <p className="text-sm text-zinc-500">Not signed in.</p>;
  }

  const handleSignOut = async () => {
    setBusy(true);
    setError(null);
    try {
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
      <div className="flex items-center gap-4 rounded-lg border border-zinc-800 bg-zinc-950 p-4">
        {user.photoUrl ? (
          <img
            src={user.photoUrl}
            alt=""
            referrerPolicy="no-referrer"
            className="h-12 w-12 rounded-full border border-zinc-800 object-cover"
          />
        ) : (
          <div className="flex h-12 w-12 items-center justify-center rounded-full border border-zinc-800 bg-zinc-900 text-sm text-zinc-400">
            {(user.email[0] ?? '?').toUpperCase()}
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-zinc-100">
            {user.name ?? user.email}
          </div>
          {user.name ? (
            <div className="truncate text-xs text-zinc-500">{user.email}</div>
          ) : null}
          {error ? <div className="mt-1 text-xs text-red-400">{error}</div> : null}
        </div>
        <button
          type="button"
          data-testid="sign-out-button"
          onClick={handleSignOut}
          disabled={busy}
          className="rounded-md border border-zinc-800 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
        >
          {busy ? 'Signing out…' : 'Sign out'}
        </button>
      </div>
      {showRecordingBlock ? (
        <RecordingActiveModal onClose={() => setShowRecordingBlock(false)} />
      ) : null}
    </>
  );
}

/**
 * "You can't sign out mid-recording" modal. Backdrop click dismisses;
 * clicking Sign out again while still recording re-fires the IPC and main
 * still refuses → modal pops again. Stopping the recording first then
 * clicking Sign out works.
 */
function RecordingActiveModal({ onClose }: { onClose: () => void }) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
    >
      <div
        className="max-w-sm rounded-lg border border-zinc-800 bg-zinc-950 p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="text-sm font-medium text-zinc-100">Recording still in progress</div>
        <div className="mt-2 text-sm text-zinc-400">
          Please stop the recording before signing out.
        </div>
        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-zinc-800 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            OK
          </button>
        </div>
      </div>
    </div>
  );
}

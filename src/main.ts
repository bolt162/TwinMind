// Load `.env` BEFORE anything else reads `process.env`. The bundled
// main.js sees `dotenv/config` as a side-effect import which calls
// `dotenv.config({ path: process.cwd() + '/.env' })` synchronously.
// In dev, `process.cwd()` is the repo root. In a packaged build there's no
// `.env` and dotenv silently no-ops — production reads from real env.
import 'dotenv/config';

/**
 * main.ts — Electron entry point.
 *
 * Architecture: §4 (three processes), §5 (composition wires services from
 * interfaces), §7.10 (power events), §8 (meeting auto-detect), §16.1
 * (onboarding gate before recording). Plus the multi-user split: Shell is
 * machine-scoped; ComposedApp is per-user and rebuilt every sign-in.
 *
 * Responsibilities (in order):
 *   1. `app.whenReady` → spawn the audio-process utility process.
 *   2. Build platform services (Darwin impls).
 *   3. Build shell (logger, crash, analytics, globalDb, authProvider).
 *   4. Initialize the auth provider; rehydrate from globalDb if applicable.
 *   5. If authenticated, build the per-user `ComposedApp` and wire all the
 *      composed-dependent behaviors (hotkeys, power monitor, meeting-detect,
 *      paste, device-change, transcription UX, upload queue listeners).
 *   6. Wire IPC handlers — auth/wizard ones always available, data-touching
 *      ones gated by `requireComposed()` so signed-out callers get a clean
 *      `not_signed_in` error rather than a null-deref crash.
 *   7. On auth_state_changed: dispose the old composed bindings, build the
 *      new ones. Broadcast AUTH_STATE_CHANGED to all windows.
 *   8. At quit, tear down composed → shell → audio-process.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  ipcMain,
  MessageChannelMain,
  powerMonitor,
  shell as electronShell,
  utilityProcess,
  type MessagePortMain,
  type UtilityProcess,
  type WebContents,
} from 'electron';

import { buildShell, type ComposedApp, type PlatformServices, type Shell } from './composition';
import { resolveTwinMindBackendConfig } from '@core/auth/twinmindBackendConfig';
import { IpcBridgeMain } from '@ipc/bridge.main';
import { PUSH, REQUEST, type SettingsPayload } from '@ipc/channels';
import type { AppSettings } from '@core/storage/SettingsStore';
import type { AudioProcessLink } from '@core/audio/AudioProcessLink';
import type { AudioToMain, MainToAudio } from '@audio-process/protocol';
import { FloatingHudWindow } from './main/FloatingHudWindow';
import { NotificationWindow } from './main/NotificationWindow';
import { NotificationCenter } from './main/NotificationCenter';
import { TranscriptionUx } from './main/TranscriptionUx';
import { TrayManager } from './main/Tray';
import { PowerMonitorAdapter } from '@core/audio/PowerMonitorAdapter';
import { MeetingAutoStopController } from '@core/meeting/MeetingAutoStopController';
import { SystemClock } from '@core/util/Clock';
import { HotkeyGestureRecognizer } from '@core/hotkey/HotkeyGestureRecognizer';
import { DarwinSecureStorage } from '@platform/darwin/DarwinSecureStorage';
import { DarwinPermissionService } from '@platform/darwin/DarwinPermissionService';
import { DarwinPasteService } from '@platform/darwin/DarwinPasteService';
import { DarwinHotkeyManager } from '@platform/darwin/DarwinHotkeyManager';
import { DarwinGlobeKeyManager } from '@platform/darwin/DarwinGlobeKeyManager';
import { DarwinDeviceMonitor } from '@platform/darwin/DarwinDeviceMonitor';
import { AccessibilityWatcher } from '@platform/darwin/AccessibilityWatcher';
import type { IMicActivityMonitor } from '@platform/IMicActivityMonitor';
import type { IGlobeKeyManager } from '@platform/IGlobeKeyManager';
import { hotkeysEqual, type Hotkey } from '@core/hotkey/HotkeyTypes';
import {
  isFnOnlyHotkey,
  meetingCollidesWithDictation,
  resolveFnAssignment,
} from '@core/hotkey/hotkeyRouting';
import { UpdateService } from '@core/update/UpdateService';

// userData folder. Set explicitly (rather than letting Electron derive from
// productName) so it stays "TwinMind" across product renames and is easy to
// reason about for support / log spelunking. Path:
//   macOS:   ~/Library/Application Support/TwinMind
//   Linux:   ~/.config/TwinMind          (if/when supported)
//   Windows: %APPDATA%/TwinMind          (if/when supported)
//
// Pre-1.0 (versions 2.0.0-pre.x) wrote to `TwinMind-V2/`. We do a one-shot
// rename here for any existing internal-tester / developer install that has
// data in the legacy folder: if the new folder doesn't exist yet AND the
// legacy folder does, atomically rename. Idempotent on subsequent launches
// (the legacy folder is gone after the first successful rename). Failure
// here is non-fatal — we fall through to setPath, which creates a fresh
// `TwinMind/`; the legacy data stays put on disk for manual recovery if
// the user notices.
const USERDATA_DIRNAME = 'TwinMind';
const LEGACY_USERDATA_DIRNAME = 'TwinMind-V2';
{
  // E2E override: each spec passes a tmpdir via TWINMIND_USER_DATA_DIR so
  // runs don't share DB / Keychain state with the user's real install.
  const override = process.env.TWINMIND_USER_DATA_DIR;
  if (override) {
    fs.mkdirSync(override, { recursive: true });
    app.setPath('userData', override);
  } else {
    const appData = app.getPath('appData');
    const newPath = path.join(appData, USERDATA_DIRNAME);
    const legacyPath = path.join(appData, LEGACY_USERDATA_DIRNAME);
    try {
      if (fs.existsSync(legacyPath) && !fs.existsSync(newPath)) {
        fs.renameSync(legacyPath, newPath);
      }
    } catch {
      // best-effort; setPath below still works against whatever's there
    }
    app.setPath('userData', newPath);
  }
}

// ─── twinmind:// custom protocol (sign-in callback) ─────────────────────────
//
// Sign-in flow: the system browser opens the TwinMind webapp; the webapp
// completes Google OAuth and redirects to `twinmind://auth/callback?token=…`.
// macOS LaunchServices routes that URL back to whichever app most recently
// registered for the `twinmind` scheme (V1 also uses it — last-writer wins,
// which the user has accepted).
//
// `setAsDefaultProtocolClient` MUST be called synchronously at module load,
// before `app.whenReady()` resolves, otherwise a click on the redirect URL
// during cold-launch can miss us. The `defaultApp` branch handles `npm run
// dev`, where Electron is launched with the entry script path in argv —
// we have to pass the resolved entry-script path so the OS knows how to
// re-launch the dev binary.
const AUTH_SCHEME = 'twinmind';
if (process.defaultApp) {
  if (process.argv.length >= 2 && typeof process.argv[1] === 'string') {
    app.setAsDefaultProtocolClient(AUTH_SCHEME, process.execPath, [
      path.resolve(process.argv[1]),
    ]);
  }
} else {
  app.setAsDefaultProtocolClient(AUTH_SCHEME);
}

// Single-instance lock. Without it, clicking a `twinmind://` link while the
// app is already running spawns a SECOND Electron process, which then has
// its own (empty) auth state and confused windows. With the lock, the OS
// routes the new launch's URL through `second-instance` on the existing
// process and the duplicate exits.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

// Buffer for URLs that arrive BEFORE shell is built (cold-launch via deep
// link). Drained inside `app.whenReady()` once `shell.authProvider` exists.
let pendingAuthCallbackUrl: string | null = null;

function routeAuthCallback(url: string): void {
  if (!url.startsWith(`${AUTH_SCHEME}://`)) return;
  if (!shell) {
    pendingAuthCallbackUrl = url;
    return;
  }
  shell.authProvider.deliverAuthCallback(url);
  // Bring TwinMind back to the foreground. The OAuth round-trip handed
  // focus to the system browser; without these the app stays behind and
  // the user has to click the dock icon (or our window in the background)
  // themselves to see the post-sign-in state. `app.focus({ steal: true })`
  // is the canonical Electron pattern for "OAuth handoff complete, claim
  // foreground from the browser" — plain `.focus()` only raises within
  // our own app, not from another foreground app.
  if (process.platform === 'darwin') app.focus({ steal: true });
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    showMainWindowOnCurrentSpace(mainWindow);
    mainWindow.focus();
  }
}

// macOS routes deep links through this event for both cold-launch (queued
// before whenReady) and warm dispatch (existing instance).
app.on('open-url', (event, url) => {
  event.preventDefault();
  routeAuthCallback(url);
});

// Windows/Linux: the URL arrives as an argv entry on the SECOND instance,
// which the OS routes through this event on the primary. macOS includes
// `additionalData` for some cases too; we keep it cross-platform by
// scanning argv. Bring the main window forward so the user sees the result.
app.on('second-instance', (_event, argv) => {
  const url = argv.find((a) => typeof a === 'string' && a.startsWith(`${AUTH_SCHEME}://`));
  if (url) routeAuthCallback(url);
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    showMainWindowOnCurrentSpace(mainWindow);
    mainWindow.focus();
  }
});

// ─── Module-level state ─────────────────────────────────────────────────────

let shell: Shell | null = null;
let composed: ComposedApp | null = null;
let composedBindings: ComposedBindings | null = null;
/**
 * Detected meeting source (app bundle id + pid) keyed by promptId, stashed when
 * a meeting is detected so the MEETING_ACCEPT handler — which only receives the
 * promptId — can arm the auto-stop watcher against the right app. Entries are
 * consumed on accept and pruned on dismiss / auto-dismiss so the map can't grow.
 */
const detectedSourceByPrompt = new Map<string, { bundleId: string | null; pid: number | null }>();
let mainWindow: BrowserWindow | null = null;
let hud: FloatingHudWindow | null = null;
let notifyWindow: NotificationWindow | null = null;
/** Owns the in-app notification stack (meeting-detection + calendar reminders). */
let notificationCenter: NotificationCenter | null = null;
let audioProcessHandle: UtilityProcess | null = null;
let audioPort: MessagePortMain | null = null;
let bridge: IpcBridgeMain | null = null;
let tray: TrayManager | null = null;
let updateService: UpdateService | null = null;
/**
 * Watches macOS Accessibility trust for transitions while the app is running.
 * On revoke: proactively stop the Globe-key CGEventTap and uiohook (also a
 * CGEventTap) before either can wedge under an untrusted process, then push
 * a banner. On re-grant: restart both and dismiss the banner. Constructed in
 * app.whenReady, disposed in before-quit.
 */
let accessibilityWatcher: AccessibilityWatcher | null = null;

/**
 * Machine-scoped UI gate. True once the wizard has been completed at least
 * once on this machine. Gates the HUD's `revealOnActiveDisplay` so the
 * floating button doesn't appear during onboarding. Read from
 * `globalDb.wizard.onboarding_completed_at` at startup; flipped by the
 * WIZARD_COMPLETE IPC handler.
 */
let onboardingComplete = false;

/**
 * Safety net for the sleep-resume prompt: armed when we show the HUD resume
 * banner and fires after the remaining resume window if the user neither
 * resumes nor dismisses (e.g. the HUD was torn down, so RESUME_DECLINE never
 * arrives). On fire it ends the still-paused session so it can't linger in
 * `paused_by_sleep`. Cleared on RESUME_ACCEPT / RESUME_DECLINE and re-armed on
 * each new prompt.
 */
let sleepResumeSafetyTimer: NodeJS.Timeout | null = null;

/**
 * Set by HOTKEY_CAPTURE_BEGIN. While non-null, the Globe (Fn) handler
 * forwards Fn down/up events here as HOTKEY_CAPTURE_KEY pushes instead of
 * running them through the gesture recognizer.
 */
let hotkeyCaptureWebContents: WebContents | null = null;

/**
 * Diagnostic status for meeting-detection. Surfaced via the
 * DIAGNOSTIC_MEETING_DETECTION_STATUS IPC.
 */
let micMonitorStatus: {
  monitorAvailable: boolean;
  monitorLoadError: string | null;
  serviceStarted: boolean;
  serviceStartedAt: number | null;
} = {
  monitorAvailable: false,
  monitorLoadError: null,
  serviceStarted: false,
  serviceStartedAt: null,
};

const PRELOAD_PATH = path.join(__dirname, 'preload.js');
const HUD_HTML = path.join(__dirname, '..', 'renderer', 'hud.html');
const MAIN_HTML = path.join(__dirname, '..', 'renderer', 'index.html');
const HUD_DEV_URL = 'http://localhost:5173/hud.html';
const MAIN_DEV_URL = 'http://localhost:5173/';
const NOTIFY_HTML = path.join(__dirname, '..', 'renderer', 'notify.html');
const NOTIFY_DEV_URL = 'http://localhost:5173/notify.html';

/**
 * Age threshold (ms) for the sibling sweep in `onChunkCompleted` that
 * unsticks 'uploading' chunks orphaned by a previous crash. Must be >=
 * the upload-fetch timeout (30 s in TwinMindAsrClient today) so we
 * never race a still-in-flight live upload.
 */
const STUCK_UPLOADING_RECOVER_THRESHOLD_MS = 30_000;

/** Meeting-detection toast auto-dismiss budget (matches the old 60 s timeout). */
const MEETING_DETECTION_AUTO_DISMISS_MS = 60_000;
/**
 * How long a calendar reminder card lingers past the event's start before
 * auto-dismissing — the "join grace" so a user running a minute or two late
 * can still hit Join.
 */
const CALENDAR_JOIN_GRACE_MS = 2 * 60_000;

// ─── ComposedBindings ────────────────────────────────────────────────────────

/**
 * Bundle of everything wired up FOR a specific composed app. Built on every
 * sign-in; disposed on sign-out. Holds the unregister callbacks for hotkeys
 * + globe key + power monitor + per-user upload-queue subscriptions, so a
 * clean dispose returns the app to its pre-auth state with no dangling
 * listeners.
 */
interface ComposedBindings {
  readonly transcriptionUx: TranscriptionUx;
  readonly primaryHotkey: Hotkey | null;
  /** Unregister fn for the configurable primary (dictation) hotkey, if any. */
  readonly primaryHotkeyUnregister: (() => void) | null;
  /** The active meeting ("Capture notes") hotkey. Always concrete (no blank
   *  state); may be Fn-only (driven by the Globe path rather than uiohook). */
  readonly meetingHotkey: Hotkey | null;
  /** Unregister fn for the configurable meeting hotkey when it's a uiohook
   *  binding. Null when meeting is Fn-only (Globe-driven) or skipped on a
   *  collision with dictation. */
  readonly meetingHotkeyUnregister: (() => void) | null;
  /** Best-effort dispose for the globe-key gesture subscription, if any. */
  readonly globeKeyDispose: (() => void) | null;
  /** Reset the Globe (Fn) gesture recognizers' pending timers. Called when a
   *  Settings change flips which mode Fn drives, so stale tap/hold state from
   *  the previous assignment can't fire against the new one. No-op when the
   *  Globe key isn't available. */
  readonly resetGlobeGestures: () => void;
  readonly powerDispose: () => void;
  /** Removes the calendar reminder due/expired subscriptions. */
  readonly calendarReminderUnsub: () => void;
  /** Removes the powerMonitor 'resume' → calendar refresh listener. */
  readonly calendarPowerUnsub: () => void;
  /** Removes the orchestrator state listener that broadcasts recording state. */
  readonly orchestratorStateDispose: () => void;
  /** Removes the upload-queue listeners (chunk_completed + chunk_failed_permanent). */
  readonly uploadQueueDispose: () => void;
  /** Removes the orchestrator's chunk_persisted listener that drains the HUD. */
  readonly chunkPersistedDispose: () => void;
  /** Auto-stops a detection-initiated meeting when the detected app's mic use
   *  ends. Armed from the meeting-detection accept paths; disarmed on detach. */
  readonly meetingAutoStop: MeetingAutoStopController;
}

// ─── BrowserWindow helpers (unchanged behavior) ─────────────────────────────

function showMainWindowOnCurrentSpace(win: BrowserWindow): void {
  if (process.platform === 'darwin') {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
    win.show();
    win.setVisibleOnAllWorkspaces(false);
  } else {
    win.show();
  }
}

function openMainOnTab(
  tab: 'recording' | 'dictations' | 'meetings' | 'settings',
  sessionId?: string,
): void {
  const navigate = (wc: WebContents) => {
    if (!bridge) return;
    try {
      bridge.broadcast(wc, PUSH.NAVIGATE_TAB, sessionId ? { tab, sessionId } : { tab });
    } catch {
      /* renderer torn down */
    }
  };
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
    mainWindow.webContents.once('did-finish-load', () => {
      if (mainWindow) navigate(mainWindow.webContents);
    });
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  showMainWindowOnCurrentSpace(mainWindow);
  mainWindow.focus();
  navigate(mainWindow.webContents);
}

function openSessionsTab(): void {
  let tab: 'dictations' | 'meetings' = 'dictations';
  try {
    const mode = composed?.jobStore.latestSessionMode();
    if (mode === 'meeting') tab = 'meetings';
  } catch {
    /* fall through to default */
  }
  openMainOnTab(tab);
  composedBindings?.transcriptionUx.onHistoryDismissed();
}

function openHome(): void {
  openMainOnTab('recording');
}

// ─── audio-process spawn (unchanged) ────────────────────────────────────────

function spawnAudioProcess(): { child: UtilityProcess; port: MessagePortMain } {
  const entry = path.join(__dirname, '..', 'audio-process', 'entry.js');
  const child = utilityProcess.fork(entry, [], { stdio: 'pipe' });
  const forward = (stream: NodeJS.ReadableStream | null, sink: NodeJS.WriteStream) => {
    if (!stream) return;
    stream.setEncoding?.('utf8');
    stream.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.length > 0) sink.write(`[audio-process] ${line}\n`);
      }
    });
  };
  forward(child.stdout, process.stdout);
  forward(child.stderr, process.stderr);

  const { port1, port2 } = new MessageChannelMain();
  child.once('spawn', () => child.postMessage({ type: 'init' }, [port2]));
  child.on('exit', (code) => {
    if (shell) {
      shell.logger.error('audio-process exited', { code });
    } else {
      console.error(`[main] audio-process exited with code ${code}`);
    }
  });
  return { child, port: port1 };
}

function makeAudioLink(port: MessagePortMain): AudioProcessLink {
  const listeners = new Set<(msg: AudioToMain) => void>();
  port.on('message', (event: Electron.MessageEvent) => {
    const msg = event.data as AudioToMain;
    for (const cb of listeners) cb(msg);
  });
  port.start();
  return {
    send(msg: MainToAudio) {
      port.postMessage(msg);
    },
    on(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };
}

function buildPlatformServices(): PlatformServices {
  const secureStorage = new DarwinSecureStorage();
  // E2E mode swaps OS-touching services for in-memory fakes so the renderer
  // and orchestrator paths run unchanged, but Playwright can fully drive
  // them. macOS TCC prompts + paste keystrokes can't be automated otherwise.
  const isE2E = process.env.TWINMIND_E2E === '1';
  const permissions = isE2E
    ? (() => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { FakePermissionService } = require('@platform/test/FakePermissionService') as typeof import('@platform/test/FakePermissionService');
        return new FakePermissionService({
          mic: 'granted',
          audioCapture: 'granted',
          accessibility: 'granted',
        });
      })()
    : new DarwinPermissionService();
  const paste = isE2E
    ? (() => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { FakePasteService } = require('@platform/test/FakePasteService') as typeof import('@platform/test/FakePasteService');
        return new FakePasteService();
      })()
    : new DarwinPasteService();
  const hotkeys = new DarwinHotkeyManager();
  const deviceMonitor = new DarwinDeviceMonitor();
  let micActivity: IMicActivityMonitor | undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DarwinMicActivityMonitor } = require('@platform/darwin/DarwinMicActivityMonitor');
    micActivity = new DarwinMicActivityMonitor();
    micMonitorStatus.monitorAvailable = true;
    console.info('[main] mic_activity_monitor_ready ok=true');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    micMonitorStatus.monitorLoadError = msg;
    console.warn(`[main] mic_activity_monitor_ready ok=false err=${msg}`);
  }
  const globeKey: IGlobeKeyManager = new DarwinGlobeKeyManager();
  return {
    secureStorage,
    permissions,
    paste,
    hotkeys,
    micActivity,
    globeKey,
    deviceMonitor,
  };
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 540,
    height: 810,
    // Lock the launch dimensions as the minimum — users can grow the window
    // but can't shrink past 540×810. Below that the tile/detail layouts get
    // visually cramped (long titles spill, transcript timestamp + text crowd
    // each other). Larger is fine; smaller is forbidden by the OS resize handles.
    minWidth: 540,
    minHeight: 810,
    show: false,
    // Light window background (top of the app gradient) so resize/launch never
    // flashes dark behind the renderer's `.app-bg`.
    backgroundColor: '#D2ECF1',
    // Hide the macOS title bar but keep the traffic-lights, overlaid on the
    // renderer's transparent top bar (Figma design). The renderer's <header>
    // is a -webkit-app-region:drag handle so the window stays draggable without
    // a title bar. `trafficLightPosition` vertically centers the lights with
    // that top-bar row.
    titleBarStyle: 'hidden',
    trafficLightPosition: { x: 20, y: 28 },
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  if (process.platform === 'darwin') {
    win.setVisibleOnAllWorkspaces(false, { visibleOnFullScreen: false });
  }
  if (process.env.NODE_ENV === 'development') {
    void win.loadURL(MAIN_DEV_URL);
  } else {
    void win.loadFile(MAIN_HTML);
  }
  win.once('ready-to-show', () => {
    if (process.platform === 'darwin') app.dock?.show();
    showMainWindowOnCurrentSpace(win);
  });
  win.on('closed', () => {
    mainWindow = null;
    if (process.platform === 'darwin') app.dock?.hide();
  });
  return win;
}

// ─── IPC: guards + handlers ─────────────────────────────────────────────────

/**
 * Refuse data IPC calls when no user is signed in. The renderer catches the
 * rejected promise and routes to SignInScreen; we do NOT crash on null deref.
 */
function requireComposed(): ComposedApp {
  if (!composed) {
    throw new Error('not_signed_in');
  }
  return composed;
}

function requireShell(): Shell {
  if (!shell) throw new Error('not_initialized');
  return shell;
}

/**
 * Gate every recording-start call site behind this. Reads the macOS mic
 * grant; if anything other than `granted` (denied, not_determined,
 * unavailable) we broadcast `MIC_PERMISSION_REQUIRED` to the HUD + every
 * renderer so the HUD shows the "Please grant Microphone permission"
 * banner, and return false so the caller short-circuits without invoking
 * the orchestrator. Returns true only when the OS has actually granted —
 * we deliberately do NOT implicitly call `permissions.request('mic')`
 * here even on `not_determined`; the banner surfaces the requirement
 * instead of firing the native prompt under the user.
 */
function ensureMicGrantedOrBanner(mode: 'dictation' | 'meeting'): boolean {
  const grant = requireShell().platform.permissions.read('mic');
  if (grant === 'granted') return true;
  if (!bridge) return false;
  const targets: WebContents[] = [];
  if (hud) targets.push(hud.webContents());
  for (const w of BrowserWindow.getAllWindows()) targets.push(w.webContents);
  // `grant` here is one of: 'denied' | 'not_determined' | 'unavailable'
  // (granted was returned above). The HUD picks the right primary action
  // based on this — see `MicPermissionBanner` in HudApp.tsx and the
  // MicPermissionRequired payload doc in channels.ts.
  for (const wc of targets) {
    try {
      bridge.broadcast(wc, PUSH.MIC_PERMISSION_REQUIRED, { mode, grant });
    } catch {
      /* renderer torn down */
    }
  }
  return false;
}

/** Cancel any pending sleep-resume safety timer. Idempotent. */
function clearSleepResumeSafetyTimer(): void {
  if (sleepResumeSafetyTimer !== null) {
    clearTimeout(sleepResumeSafetyTimer);
    sleepResumeSafetyTimer = null;
  }
}

/**
 * Arm the sleep-resume safety timer: after `remainingMs`, if the session is
 * still paused (the user neither resumed nor dismissed), end it so it can't
 * linger in `paused_by_sleep`. `endSleepPaused` is idempotent, so a resume or
 * decline in the meantime makes the eventual fire a harmless no-op.
 */
function armSleepResumeSafetyTimer(sessionId: string, remainingMs: number): void {
  clearSleepResumeSafetyTimer();
  const delay = Math.max(0, remainingMs);
  sleepResumeSafetyTimer = setTimeout(() => {
    sleepResumeSafetyTimer = null;
    composed?.orchestrator.endSleepPaused(sessionId, 'sleep_timeout');
  }, delay);
}

function wireIpc(b: IpcBridgeMain): void {
  // ── Auth (always available — touches shell) ──────────────────────────────
  b.handle(REQUEST.AUTH_GET_STATE, () => requireShell().authProvider.getViewState());
  b.handle(REQUEST.AUTH_SIGN_IN, async () => {
    const r = await requireShell().authProvider.signIn();
    if (!r.ok) {
      // Surface sign-in failures (network, cancelled, config_missing, …)
      // to analytics. Done at the IPC boundary instead of inside the
      // provider so we don't have to inject analytics into the auth code.
      requireShell().analytics.track('error_occurred', {
        type: 'auth_sign_in',
        error: r.error ?? 'unknown',
        message: r.message ? r.message.slice(0, 200) : null,
      });
    }
    return {
      ok: r.ok,
      ...(r.error ? { error: r.error } : {}),
      ...(r.message ? { message: r.message } : {}),
    };
  });
  b.handle(REQUEST.AUTH_SIGN_OUT, async () => {
    // Sign-out blocks while audio is being captured — abandoning the
    // session mid-record would orphan the in-flight chunk (no chunk row,
    // no transcript, file stuck on disk under the old user's data dir).
    // The renderer's AccountCard shows a modal to the user when it sees
    // `recording_active`. The auto-sign-out path in TwinMindAuthProvider
    // (permanent refresh-token errors) calls signOut() directly and is
    // not affected by this IPC-level guard.
    const orchState = composed?.orchestrator.state ?? 'idle';
    if (orchState === 'starting' || orchState === 'recording' || orchState === 'stopping') {
      return { ok: false, error: 'recording_active' as const };
    }
    await requireShell().authProvider.signOut();
    return { ok: true };
  });
  b.handle(REQUEST.AUTH_CANCEL_SIGN_IN, () => {
    // No-op when no signIn is in flight. The provider aborts whichever
    // signal is current; the in-flight promise resolves with error='cancelled'.
    requireShell().authProvider.cancelSignIn();
    return {};
  });
  b.handle(REQUEST.AUTH_LIST_USERS, () => {
    const rows = requireShell().globalDb.listUsers();
    return {
      users: rows.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        photoUrl: u.photoUrl,
        lastSignedInAt: u.lastSignedInAt,
        hasRefreshToken: u.hasRefreshToken,
      })),
    };
  });

  // ── Update (always available — UpdateService is shell-scoped) ────────────
  // Disabled in dev / non-darwin — the service short-circuits internally and
  // returns a `disabled: true` state snapshot, so handlers below never have
  // to special-case that path.
  b.handle(REQUEST.UPDATE_GET_STATE, () => {
    if (!updateService) {
      // Shell not yet built — return a synthetic disabled snapshot. The
      // renderer subscribes to UPDATE_STATE_CHANGED for the real one.
      return {
        phase: 'idle' as const,
        version: null,
        progressPercent: null,
        error: null,
        disabled: true,
        currentVersion: app.getVersion(),
      };
    }
    return updateService.getState();
  });
  b.handle(REQUEST.UPDATE_CHECK_NOW, () => {
    updateService?.checkNow();
    return {};
  });
  b.handle(REQUEST.UPDATE_QUIT_AND_INSTALL, () => {
    if (!updateService) return { ok: false, error: 'not_ready' as const };
    const r = updateService.quitAndInstall();
    return r.error ? { ok: r.ok, error: r.error } : { ok: r.ok };
  });

  // ── Wizard (always available — touches globalDb) ─────────────────────────
  b.handle(REQUEST.WIZARD_GET_STATUS, () => ({
    onboardingCompletedAt: requireShell().globalDb.getOnboardingCompletedAt(),
  }));
  b.handle(REQUEST.WIZARD_COMPLETE, () => {
    const s = requireShell();
    s.globalDb.setOnboardingCompletedAt(Date.now());
    onboardingComplete = true;
    // Onboarding just finished: if the chosen (or default) hotkey is Fn, this
    // is the moment we're allowed to seize the Globe key.
    reconcileGlobeTap();
    hud?.revealOnActiveDisplay();
    return {};
  });

  // ── Permissions (always available — platform.permissions lives on shell) ──
  b.handle(REQUEST.PERMISSIONS_REQUEST_MIC, async () => ({
    granted: (await requireShell().platform.permissions.request('mic')) === 'granted',
  }));
  b.handle(REQUEST.PERMISSIONS_REQUEST_AUDIO_CAP, async () => ({
    granted: (await requireShell().platform.permissions.request('audioCapture')) === 'granted',
  }));
  b.handle(REQUEST.PERMISSIONS_REQUEST_ACCESSIBILITY, async () => {
    const grant = await requireShell().platform.permissions.request('accessibility');
    return { granted: grant === 'granted' };
  });
  b.handle(REQUEST.PERMISSIONS_READ, async ({ kind }) => ({
    grant: requireShell().platform.permissions.read(kind),
  }));
  b.handle(REQUEST.PERMISSIONS_OPEN_SYSTEM_SETTINGS, async ({ kind }) => {
    await requireShell().platform.permissions.openSystemSettings(kind);
    return {};
  });

  // ── Settings (require composed; settings are per-user) ───────────────────
  b.handle(REQUEST.SETTINGS_GET, () =>
    requireComposed().settings.load().settings as unknown as SettingsPayload,
  );
  b.handle(REQUEST.SETTINGS_SET, async (input) => {
    const c = requireComposed();
    const prevSettings = c.settings.load().settings;
    const prevCalendarEnabled = prevSettings.calendar.enabled;
    const prevNotificationsEnabled = prevSettings.notifications.enabled;
    const next = input as unknown as AppSettings;
    c.settings.save(next);
    // React to a calendar on/off toggle: clear cards when disabling, kick an
    // immediate fetch when enabling. The sync service reads enablement live.
    const nextCalendarEnabled = next.calendar?.enabled ?? prevCalendarEnabled;
    if (prevCalendarEnabled && !nextCalendarEnabled) {
      notificationCenter?.clearCalendarCards();
    } else if (!prevCalendarEnabled && nextCalendarEnabled) {
      c.calendarSync.checkNow('manual');
    }
    // React to the notifications master switch (gates ALL in-app banners).
    // Off: pull every banner that's currently on screen. On: re-surface any
    // calendar reminder still inside its lead window (the sync service kept
    // running and deliberately didn't consume its dedup while off).
    const nextNotificationsEnabled = next.notifications?.enabled ?? prevNotificationsEnabled;
    if (prevNotificationsEnabled && !nextNotificationsEnabled) {
      notificationCenter?.clearAll();
    } else if (!prevNotificationsEnabled && nextNotificationsEnabled) {
      c.calendarSync.scanRemindersNow();
    }
    // Hot-reload either hotkey if it changed. Both are re-registered on the
    // SAME composed app (no restart). The Fn-usage suppression + Globe routing
    // depend on the COMBINATION of the two, so recompute those once after both.
    const nextPrimary = (next.hotkeys?.primary ?? null) as Hotkey | null;
    const nextMeeting = (next.hotkeys?.meeting ?? null) as Hotkey | null;
    if (composedBindings) {
      const prevFnTarget = resolveFnAssignment(
        composedBindings.primaryHotkey,
        composedBindings.meetingHotkey,
      );
      const primaryChanged = !hotkeysEqual(composedBindings.primaryHotkey, nextPrimary);
      const meetingChanged = !hotkeysEqual(composedBindings.meetingHotkey, nextMeeting);
      if (primaryChanged || meetingChanged) {
        // Re-register only what changed, to avoid needless unregister/register
        // churn. We DO re-register the meeting binding whenever EITHER changed
        // though: a dictation change can free up (or create) a collision that
        // flips meeting eligibility, so its registration must be recomputed.
        let primaryUnreg = composedBindings.primaryHotkeyUnregister;
        if (primaryChanged) {
          composedBindings.primaryHotkeyUnregister?.();
          primaryUnreg =
            nextPrimary && !isFnOnlyHotkey(nextPrimary)
              ? registerPrimaryHotkey(c, nextPrimary)
              : null;
        }
        composedBindings.meetingHotkeyUnregister?.();
        const meetingUnreg = registerMeetingHotkeyIfEligible(c, nextMeeting, nextPrimary, c.logger);
        composedBindings = {
          ...composedBindings,
          primaryHotkey: nextPrimary,
          primaryHotkeyUnregister: primaryUnreg,
          meetingHotkey: nextMeeting,
          meetingHotkeyUnregister: meetingUnreg,
        };
        // Start or stop the Globe tap to match the new Fn-ownership: switching
        // TO an Fn hotkey installs it; switching AWAY frees the Globe key back
        // to the OS (emoji panel works again everywhere). No AppleFnUsageType
        // write — suppression is entirely in the tap. If a capture is still
        // open, reconcileGlobeTap keeps the tap up until HOTKEY_CAPTURE_END.
        reconcileGlobeTap();
        // If which mode owns Fn flipped, clear any stale gesture state so a
        // pending tap/hold from the old assignment can't fire on the new one.
        const nextFnTarget = resolveFnAssignment(nextPrimary, nextMeeting);
        if (nextFnTarget !== prevFnTarget) composedBindings.resetGlobeGestures();
        broadcastHotkeyChanged(nextPrimary, nextMeeting);
      }
    }
    c.notifySettingsChanged();
    return {};
  });

  // ── Sessions / dictations / recording (require composed) ─────────────────
  b.handle(REQUEST.SESSION_LIST, ({ limit }) => {
    const c = requireComposed();
    return {
      sessions: c.jobStore.listSessionsWithFailureCounts(limit ?? 50).map((s) => {
        const audioMs = c.jobStore.getMaxChunkEndMsForSession(s.id);
        return {
          id: s.id,
          mode: s.mode,
          status: s.status,
          startedAt: s.started_at,
          endedAt: s.ended_at,
          title: s.title,
          failedCount: s.failed_count,
          audioDurationMs: audioMs > 0 ? audioMs : null,
          summaryStatus: s.summary_status,
          summaryId: s.summary_id,
          hasText: s.has_text === 1,
        };
      }),
    };
  });
  b.handle(REQUEST.SESSION_GET, ({ sessionId }) => {
    const c = requireComposed();
    const r = c.jobStore.getSessionWithTranscripts(sessionId);
    if (!r) throw new Error(`session ${sessionId} not found`);
    const audioMs = c.jobStore.getMaxChunkEndMsForSession(sessionId);
    return {
      id: r.session.id,
      mode: r.session.mode,
      status: r.session.status,
      startedAt: r.session.started_at,
      endedAt: r.session.ended_at,
      title: r.session.title,
      failedCount: c.jobStore.countFailedChunks(sessionId),
      audioDurationMs: audioMs > 0 ? audioMs : null,
      summaryStatus: r.session.summary_status,
      summaryId: r.session.summary_id,
      hasText: r.transcripts.some((t) => t.text.trim().length > 0),
      transcripts: r.transcripts,
    };
  });
  b.handle(REQUEST.SESSION_DELETE, async ({ sessionId }) => {
    const c = requireComposed();
    const session = c.jobStore.getSession(sessionId);
    // Unknown id — already gone. Idempotent success.
    if (!session) return { status: 'ok' as const };

    // Quiescence gate: never delete a session that's still being produced or
    // processed. Deleting the live recording would strand the audio-process;
    // deleting while chunks are uploading or a summary is pending risks the
    // backend resurrecting the meeting right after we delete it (an in-flight
    // /transcribe or /summary POST landing post-delete). The renderer turns
    // 'busy' into a "still processing — try again" prompt.
    const isLive =
      session.status === 'active' || c.orchestrator.currentSessionId === sessionId;
    const summaryPending = session.summary_status === 'pending';
    const hasInFlight = c.jobStore.sessionHasInFlightChunks(sessionId);
    if (isLive || summaryPending || hasInFlight) {
      c.logger.info('session delete deferred (busy)', {
        sessionId,
        status: session.status,
        summaryStatus: session.summary_status,
      });
      return { status: 'busy' as const };
    }

    // Meetings with a backend footprint must be removed from the backend
    // FIRST; only delete locally if that succeeds, so the two stay consistent.
    // Dictations and purely-local meetings (all VAD-skipped — no real-provider
    // transcript, never summarized) have no backend record, so we skip the
    // call rather than risk a spurious failure on an unknown meeting_id.
    const hasBackendFootprint =
      c.jobStore.sessionHasBackendTranscript(sessionId) || session.summary_status !== null;
    if (session.mode === 'meeting' && hasBackendFootprint) {
      try {
        await c.summaryClient.deleteSummary(sessionId);
      } catch (err) {
        c.logger.warn('delete_summary failed; leaving local row intact', {
          sessionId,
          message: err instanceof Error ? err.message : String(err),
        });
        return { status: 'backend_failed' as const };
      }
    }

    // A paused session may carry a pending resume snapshot in the orchestrator;
    // drop it so a later wake / device-reconnect can't resume a deleted session.
    if (
      session.status === 'paused_by_sleep' ||
      session.status === 'paused_by_device_loss'
    ) {
      c.orchestrator.forgetPausedSession(sessionId);
    }

    c.jobStore.deleteSession(sessionId);
    return { status: 'ok' as const };
  });
  b.handle(REQUEST.SESSION_UPDATE_TITLE, ({ sessionId, title }) => {
    const cleaned = title === null ? null : title.trim() === '' ? null : title.trim();
    requireComposed().jobStore.updateSessionTitle(sessionId, cleaned);
    return {};
  });
  b.handle(REQUEST.DICTATION_LIST, ({ limit }) => {
    const c = requireComposed();
    return {
      dictations: c.jobStore.listDictationsWithTranscripts(limit ?? 50).map((d) => {
        const audioMs = c.jobStore.getMaxChunkEndMsForSession(d.id);
        return { ...d, audioDurationMs: audioMs > 0 ? audioMs : null };
      }),
    };
  });
  b.handle(REQUEST.SESSION_RETRY_FAILED, ({ sessionId }) => {
    const c = requireComposed();
    const retriedIds = c.jobStore.resetFailedToCaptured(sessionId);
    if (retriedIds.length > 0) {
      composedBindings?.transcriptionUx.onRetryRequested(sessionId, retriedIds);
    }
    return { retried: retriedIds.length };
  });
  b.handle(REQUEST.SESSION_RETRY_SUMMARY, async ({ sessionId }) => {
    // Same code path as the auto-trigger. fireSummary refuses to re-enter
    // a 'pending' or 'completed' session, so the user clicking the button
    // multiple times can't double-fire.
    requireComposed();
    await fireSummary(sessionId);
    return {};
  });
  b.handle(REQUEST.SESSION_OPEN_SUMMARY, async ({ sessionId }) => {
    // Main constructs the deep link from the configured TWINMIND_APP_URL and
    // the session id — the renderer never sees a URL it could spoof. We also
    // refuse to open the link until the summary is actually completed so the
    // user doesn't land on a 404 in the web app.
    const c = requireComposed();
    const session = c.jobStore.getSession(sessionId);
    if (!session) throw new Error(`session ${sessionId} not found`);
    if (session.summary_status !== 'completed') {
      throw new Error('Summary not ready');
    }
    const cfgRes = resolveTwinMindBackendConfig();
    if (!cfgRes.ok) {
      throw new Error('Backend not configured');
    }
    const url = `${cfgRes.config.appUrl}/m/${encodeURIComponent(sessionId)}`;
    await electronShell.openExternal(url);
    return {};
  });
  b.handle(REQUEST.MAIN_SHOW_SESSIONS_TAB, () => {
    openSessionsTab();
    return {};
  });
  b.handle(REQUEST.MAIN_SHOW_SESSION, (input) => {
    // Bring the main window forward on the session's tab. Meetings deep-link
    // into the SessionDetail (live transcript) view via the sessionId in the
    // NAVIGATE_TAB payload; dictations have no detail view, so we just land on
    // the Dictations tab. Driven by the HUD recording waveform click.
    if (input.mode === 'meeting') {
      openMainOnTab('meetings', input.sessionId);
    } else {
      openMainOnTab('dictations');
    }
    return {};
  });
  b.handle(REQUEST.MAIN_SHOW_HOME, () => {
    openHome();
    return {};
  });
  b.handle(REQUEST.MAIN_OPEN_WEB_APP, async () => {
    // URL resolved server-side from the same config that drives the
    // per-meeting "View Summary" deep link (main.ts:733). Renderer never
    // sees a URL it could spoof. Defaults to `https://app.twinmind.com`;
    // overridable via `TWINMIND_APP_URL` env var (e.g., staging builds).
    // The "View All Memories" button lands on the search sidebar.
    const cfgRes = resolveTwinMindBackendConfig();
    if (!cfgRes.ok) throw new Error('Backend not configured');
    await electronShell.openExternal(`${cfgRes.config.appUrl}/?sidebar=search`);
    return {};
  });
  b.handle(REQUEST.MAIN_OPEN_DISCORD, async () => {
    // Fixed invite URL — renderer can't supply one (Settings → Help → Report
    // on Discord). Keeps the open-external surface narrow, like the web-app open.
    await electronShell.openExternal('https://discord.com/invite/nb9bMfXtGT');
    return {};
  });
  b.handle(REQUEST.ANALYTICS_TRACK, ({ event, properties }) => {
    // Renderer UI events funnel through the single shell-owned Amplitude
    // client (§13.3). Input is already validated against the event allow-list
    // by the IPC layer. Analytics is shell-scoped, so it survives sign-out and
    // is always available once the app has booted.
    requireShell().analytics.track(event, properties);
    return {};
  });
  b.handle(REQUEST.HOTKEY_CAPTURE_BEGIN, (_input, ctx) => {
    const sender = ctx?.sender as WebContents | undefined;
    hotkeyCaptureWebContents = sender ?? null;
    // Ensure the tap is running so the picker can detect Fn (it's invisible to
    // KeyboardEvent/uiohook). Also suppresses the panel during assignment.
    reconcileGlobeTap();
    sender?.once('destroyed', () => {
      if (hotkeyCaptureWebContents === sender) {
        hotkeyCaptureWebContents = null;
        // Picker window vanished without an END — re-evaluate so the tap doesn't
        // stay stuck on when Fn isn't actually owned.
        reconcileGlobeTap();
      }
    });
    return {};
  });
  b.handle(REQUEST.HOTKEY_CAPTURE_END, (_input, ctx) => {
    const sender = ctx?.sender as WebContents | undefined;
    if (!sender || hotkeyCaptureWebContents === sender) {
      hotkeyCaptureWebContents = null;
      // Capture closed: drop the tap unless Fn is now owned (e.g. the user kept
      // a non-Fn hotkey, so the Globe key returns to the OS).
      reconcileGlobeTap();
    }
    return {};
  });
  b.handle(REQUEST.RECORDING_LIST_INPUT_DEVICES, () => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const native = require('@twinmind/coreaudio-darwin') as {
        listInputDevices?: () => Array<{
          id: string;
          name: string;
          isDefault: boolean;
          kind: 'built_in' | 'bluetooth' | 'usb' | 'other';
        }>;
      };
      const devices = typeof native.listInputDevices === 'function' ? native.listInputDevices() : [];
      return { devices };
    } catch {
      return { devices: [] };
    }
  });
  b.handle(REQUEST.DIAGNOSTIC_MEETING_DETECTION_STATUS, () => {
    const c = requireComposed();
    const rows = c.jobStore.listMicActivityEvents(50);
    return {
      monitorAvailable: micMonitorStatus.monitorAvailable,
      monitorLoadError: micMonitorStatus.monitorLoadError,
      serviceStarted: micMonitorStatus.serviceStarted,
      serviceStartedAt: micMonitorStatus.serviceStartedAt,
      recentEvents: rows.map((r) => ({
        id: r.id,
        occurredAt: r.occurred_at,
        state: r.state,
        sourcePid: r.source_pid,
        sourceBundle: r.source_bundle,
        meta: r.meta,
      })),
    };
  });

  b.handle(REQUEST.REC_START_DICTATION, () => {
    const c = requireComposed();
    if (composedBindings?.transcriptionUx.isBlockingNewRecording()) return {};
    if (!ensureMicGrantedOrBanner('dictation')) return {};
    c.orchestrator.startDictation();
    hud?.revealOnActiveDisplay();
    return {};
  });
  b.handle(REQUEST.REC_STOP_DICTATION, () => {
    requireComposed().orchestrator.stop();
    return {};
  });
  b.handle(REQUEST.REC_START_MEETING, ({ title }) => {
    const c = requireComposed();
    if (composedBindings?.transcriptionUx.isBlockingNewRecording()) {
      throw new Error('Busy processing previous recording');
    }
    // Meeting REQ's contract is `{ sessionId }`; if mic permission is
    // denied we still need to return a string, so throw — the renderer's
    // .catch(() => {}) swallows it and the broadcasted banner is what the
    // user actually sees.
    if (!ensureMicGrantedOrBanner('meeting')) {
      throw new Error('Microphone permission required');
    }
    const sessionId = c.orchestrator.startMeeting({ title });
    hud?.revealOnActiveDisplay();
    return { sessionId };
  });
  b.handle(REQUEST.REC_STOP_MEETING, ({ sessionId }) => {
    const c = requireComposed();
    if (c.orchestrator.currentSessionId === sessionId) c.orchestrator.stop();
    return {};
  });
  b.handle(REQUEST.REC_DICTATION_LIMIT_DISMISS, () => {
    // Fired by both the Dismiss and Dictate buttons on the HUD's 5-min
    // limit banner. Just clears the banner state; the Dictate button
    // separately invokes REC_START_DICTATION right after.
    composedBindings?.transcriptionUx.onDictationLimitDismissed();
    return {};
  });
  b.handle(REQUEST.REC_MEETING_LIMIT_DISMISS, () => {
    // Fired by the Dismiss button on the HUD's 15-hour meeting-limit banner.
    // Just clears the banner state; recompute lands on 'processing' if the
    // stopped meeting's chunks are still uploading, else 'idle'.
    composedBindings?.transcriptionUx.onMeetingLimitDismissed();
    return {};
  });
  // ── In-app meeting-detection prompt (replaces the old system notification) ──
  // The toast in the NotificationWindow calls these. Accept starts a meeting
  // and records the outcome; dismiss/timeout just records the outcome. Both
  // hide the toast. Mirrors the logic the old notification's action callback
  // ran inline.
  b.handle(REQUEST.MEETING_ACCEPT, ({ promptId }) => {
    const c = requireComposed();
    notificationCenter?.removeMeetingByPromptId(promptId);
    // Recover (and consume) the detected source stashed when this prompt fired,
    // so we can arm the auto-stop watcher against the right app below.
    const detected = detectedSourceByPrompt.get(promptId) ?? null;
    detectedSourceByPrompt.delete(promptId);
    c.meetingDetection?.recordOutcome(promptId, 'accepted');
    c.analytics.track('meeting_notification_outcome', { action: 'accepted' });
    // Mic-permission gate, same as every other start path. If it's not
    // granted, ensureMicGrantedOrBanner pushes the HUD banner and we bail.
    if (!ensureMicGrantedOrBanner('meeting')) return {};
    const sessionId = c.orchestrator.startMeeting();
    // Detection-initiated → arm auto-stop so the meeting ends when the detected
    // app releases the mic. Only when we know which app it was (bundle id);
    // otherwise the meeting runs until a manual/cap stop, as before.
    if (detected?.bundleId) {
      composedBindings?.meetingAutoStop.arm({
        sessionId,
        bundleId: detected.bundleId,
        pid: detected.pid,
      });
    }
    hud?.revealOnActiveDisplay();
    return {};
  });
  b.handle(REQUEST.MEETING_DISMISS, ({ promptId, reason }) => {
    const c = requireComposed();
    notificationCenter?.removeMeetingByPromptId(promptId);
    detectedSourceByPrompt.delete(promptId);
    c.meetingDetection?.recordOutcome(promptId, reason);
    c.analytics.track('meeting_notification_outcome', { action: reason });
    return {};
  });
  // ── Calendar reminder actions (Join Meeting / Dismiss / manual refresh) ──
  b.handle(REQUEST.CALENDAR_REMINDER_JOIN, ({ eventId }) => {
    const c = requireComposed();
    // Read the URL from the live card BEFORE removing it — the card (and its
    // resolved URL) can outlive the cache row during the post-start grace.
    const meetUrl = notificationCenter?.getCalendarMeetUrl(eventId) ?? null;
    notificationCenter?.removeCalendarByEventId(eventId);
    // Open the meeting link FIRST so it opens even if recording can't start.
    if (meetUrl) {
      void electronShell.openExternal(meetUrl).catch((err) => {
        c.logger.warn('calendar: openExternal failed', {
          message: err instanceof Error ? err.message : String(err),
        });
      });
    }
    // Gated TwinMind recording start: skip if we're already recording /
    // processing (don't double-start), else apply the same mic-permission gate
    // as every other start path.
    const alreadyBusy =
      c.orchestrator.state === 'recording' ||
      (composedBindings?.transcriptionUx.isBlockingNewRecording() ?? false);
    if (alreadyBusy) {
      c.analytics.track('calendar_notification_outcome', { action: 'joined_no_record' });
      return {};
    }
    if (!ensureMicGrantedOrBanner('meeting')) {
      c.analytics.track('calendar_notification_outcome', { action: 'joined_no_record' });
      return {};
    }
    c.orchestrator.startMeeting();
    hud?.revealOnActiveDisplay();
    c.analytics.track('calendar_notification_outcome', { action: 'joined' });
    return {};
  });
  b.handle(REQUEST.CALENDAR_REMINDER_DISMISS, ({ eventId }) => {
    notificationCenter?.removeCalendarByEventId(eventId);
    requireComposed().analytics.track('calendar_notification_outcome', { action: 'dismissed' });
    return {};
  });
  b.handle(REQUEST.CALENDAR_REFRESH, () => {
    requireComposed().calendarSync.checkNow('manual');
    return {};
  });
  // ── In-app sleep/resume prompt (replaces the old system notification) ──
  // Fired by the HUD's resume banner "Resume" button. Continues the SAME
  // paused session (id/mode/timeline preserved) via resumeFromSleep — no
  // longer a fresh meeting. "End" / 60s timeout come back via RESUME_DECLINE.
  b.handle(REQUEST.RESUME_ACCEPT, ({ sessionId }) => {
    const c = requireComposed();
    clearSleepResumeSafetyTimer();
    const pending = c.orchestrator.peekSleepResume();
    if (!pending) {
      c.logger.warn('RESUME_ACCEPT: no pending sleep-resume session', { sessionId });
      return {};
    }
    if (pending.sessionId !== sessionId) {
      c.logger.warn('RESUME_ACCEPT: sessionId mismatch', {
        requested: sessionId,
        pending: pending.sessionId,
      });
    }
    // Gate on the mic permission with the ORIGINAL mode (a dictation resumes
    // as a dictation). If it's been revoked while asleep, the banner is shown
    // and the paused session is left intact for another attempt.
    if (!ensureMicGrantedOrBanner(pending.mode)) return {};
    c.orchestrator.resumeFromSleep();
    hud?.revealOnActiveDisplay();
    return {};
  });
  // Fired by the HUD's resume banner "End" button or its 60s timeout. Ends the
  // paused session so it doesn't sit in `paused_by_sleep` forever. Idempotent.
  b.handle(REQUEST.RESUME_DECLINE, ({ sessionId }) => {
    clearSleepResumeSafetyTimer();
    requireComposed().orchestrator.endSleepPaused(sessionId, 'sleep_declined');
    return {};
  });
  b.handle(REQUEST.REC_RESUME_FROM_DEVICE_LOSS, ({ sessionId, deviceId }) => {
    const c = requireComposed();
    const current = c.settings.load().settings;
    c.settings.save({
      ...current,
      recording: { ...current.recording, inputDeviceId: deviceId },
    });
    const resumed = c.orchestrator.resumeFromDeviceLoss(deviceId);
    if (resumed !== sessionId) {
      c.logger.warn('resumeFromDeviceLoss: sessionId mismatch or no pending session', {
        requested: sessionId,
        resumed,
      });
    }
    return {};
  });

  b.handle(REQUEST.DIAGNOSTIC_EXPORT_BUNDLE, () => ({
    path: path.join(requireComposed().userDataDir, 'crash-bundles'),
  }));
  b.handle(REQUEST.HUD_BEGIN_DRAG, () => {
    hud?.beginDrag();
    return {};
  });
  b.handle(REQUEST.HUD_DRAG_MOVE_BY, ({ dx, dy }) => {
    hud?.dragMoveBy(dx, dy);
    return {};
  });
  b.handle(REQUEST.HUD_END_DRAG, () => {
    hud?.endDrag();
    return {};
  });
  b.handle(REQUEST.HUD_SET_MOUSE_IGNORE, ({ ignore }) => {
    hud?.setMouseIgnore(ignore);
    return {};
  });
  b.handle(REQUEST.HUD_SET_VISUAL_STATE, ({ visual }) => {
    hud?.setVisualState(visual);
    return {};
  });
  // Floating-button hide/show preference (machine-scoped GlobalDb). GET seeds
  // the Settings toggle; SET routes through the one applier shared with the
  // tray menu so both surfaces (and the HUD itself) stay in sync.
  b.handle(REQUEST.HUD_VISIBILITY_GET, () => ({
    hidden: requireShell().globalDb.getFloatingButtonHidden(),
  }));
  b.handle(REQUEST.HUD_VISIBILITY_SET, ({ hidden }) => {
    applyFloatingButtonHidden(hidden);
    return {};
  });
  b.handle(REQUEST.DATA_DELETE_EVERYTHING, async () => {
    const c = requireComposed();
    c.logger.warn('data.deleteEverything invoked — full nuke for this user');

    if (c.orchestrator.state === 'recording') {
      c.orchestrator.stop('user_wipe');
    }
    await c.uploadQueue.stop();
    c.jobStore.wipeAll();
    const recDir = path.join(c.userDataDir, 'recordings');
    try {
      fs.rmSync(recDir, { recursive: true, force: true });
      fs.mkdirSync(recDir, { recursive: true, mode: 0o700 });
    } catch (e) {
      c.logger.error('failed to clear recordings dir', { err: String(e) });
    }
    c.uploadQueue.start();
    c.analytics.track('data_deleted', {});
    return {};
  });

  // Legacy-data import — placeholder until step 7 wires the actual file move.
  b.handle(REQUEST.STORAGE_IMPORT_LEGACY, () => {
    return { imported: false, sessionsImported: 0 };
  });
}

// ─── Hotkey + globe-key (per-user, but the platform manager lives on shell) ──
//
// The pure routing/collision decisions (isFnOnlyHotkey, effectiveDictationHotkey,
// resolveFnAssignment, meetingCollidesWithDictation) live in @core/hotkey/
// hotkeyRouting so they're Electron-free + exhaustively unit-tested. Everything
// below wires Electron side effects (registration, Globe routing, Fn-usage)
// around them.

// ─── Shared hotkey actions (the cross-mode lockout lives here) ───────────────
//
// All four hotkey entry points — the configurable dictation + meeting hotkeys
// (uiohook) and the Globe/Fn key routed to either mode — funnel through these
// helpers so the start/stop rules are identical everywhere.
//
// Lockout: starts are idle-gated (a recording of EITHER mode means the
// orchestrator is not idle, so the other mode's hotkey can't start a second
// session), and stops are mode-gated (a single-tap only stops a session whose
// mode matches the hotkey). Net effect: while a meeting records the dictation
// hotkey is inert, and while a dictation records the meeting hotkey is inert.
// The app being paused (sleep / device-loss) is also non-idle, so both
// hotkeys are inert there too.

/** Start hands-free/PTT dictation if allowed. Returns true iff it started
 *  (callers latch this so a hold only stops the session it itself began). */
function startDictationViaHotkey(c: ComposedApp): boolean {
  if (c.orchestrator.state !== 'idle') return false;
  if (composedBindings?.transcriptionUx.isBlockingNewRecording()) return false;
  if (!ensureMicGrantedOrBanner('dictation')) return false;
  c.orchestrator.startDictation();
  hud?.revealOnActiveDisplay();
  return true;
}

/** Start a meeting if allowed (idle + not blocked + mic granted). */
function startMeetingViaHotkey(c: ComposedApp): void {
  if (c.orchestrator.state !== 'idle') return;
  if (composedBindings?.transcriptionUx.isBlockingNewRecording()) return;
  if (!ensureMicGrantedOrBanner('meeting')) return;
  c.orchestrator.startMeeting();
  hud?.revealOnActiveDisplay();
}

/** Stop the active session ONLY if its mode matches — the mode gate that makes
 *  a single-tap of one mode's hotkey inert during the other mode's recording. */
function stopIfActiveMode(c: ComposedApp, mode: 'dictation' | 'meeting'): void {
  if (c.orchestrator.state === 'recording' && c.orchestrator.snapshot().mode === mode) {
    c.orchestrator.stop('user');
  }
}

/**
 * Sentinel persisted in `globalDb.kv['fn_usage_type_saved']` to mean "the OS
 * was already at 0 when we first looked, so we don't own that state and
 * have nothing to restore."
 */
const FN_USAGE_NOT_OWNED = '__none__';

/**
 * Lazy-load the native Fn-usage helper. Returns null on non-darwin, when
 * the addon is missing, or when the export is unavailable. All failure
 * modes are silent — best-effort, never a regression versus pre-helper.
 */
function loadFnUsageNative(logger: Shell['logger']): {
  get(): number | null;
  set(value: number): boolean;
} | null {
  if (process.platform !== 'darwin') return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const native = require('@twinmind/coreaudio-darwin') as {
      fnUsageType?: () => { get(): number | null; set(value: number): boolean };
    };
    return native.fnUsageType?.() ?? null;
  } catch (err) {
    logger.warn('fn-usage-type native helper unavailable', {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * One-time migration off the legacy AppleFnUsageType mechanism.
 *
 * Earlier builds set AppleFnUsageType=0 ("Do Nothing") to stop Fn from popping
 * the emoji/symbols panel, saving the user's prior value in GlobalDb.kv. The
 * panel is now suppressed entirely inside the Globe CGEventTap (it drops the
 * synthesized keycode-179 Globe-action event — see GlobeKey.mm), so we never
 * touch the system preference again: System Settings keeps showing whatever the
 * user chose, with no machine-wide change.
 *
 * This hands back any value we previously stamped. If the OS still reads 0
 * (i.e. we still own the state) we restore the saved value; if the user changed
 * it externally we respect that. Either way the saved record is dropped, so the
 * migration is a no-op on every subsequent launch. Best-effort and idempotent.
 */
function migrateOffFnUsagePref(
  deps: { globalDb: Shell['globalDb']; logger: Shell['logger'] },
): void {
  const saved = deps.globalDb.getFnUsageSaved();
  if (saved === null) return;
  if (saved === FN_USAGE_NOT_OWNED) {
    deps.globalDb.clearFnUsageSaved();
    return;
  }
  const fn = loadFnUsageNative(deps.logger);
  if (fn) {
    const cur = fn.get();
    if (cur === 0) {
      const previous = Number.parseInt(saved, 10);
      if (!Number.isNaN(previous)) {
        const ok = fn.set(previous);
        deps.logger.info('fn-usage-type migrated back to user value', {
          restored: previous,
          ok,
        });
      }
    }
    // If cur !== 0 the user changed it externally — leave it alone.
  }
  // Drop our record regardless: we never own this preference again.
  deps.globalDb.clearFnUsageSaved();
}

function registerPrimaryHotkey(c: ComposedApp, hotkey: Hotkey): () => void {
  // Dictation hotkey. Hold = press-to-talk; double-tap = hands-free dictation
  // (runs until single-tap stops it); single-tap = stop hands-free dictation.
  // All gating (idle-only start, mic, the cross-mode lockout) lives in the
  // shared helpers so every entry point behaves identically.
  let holdStarted = false;
  const gesture = new HotkeyGestureRecognizer({
    onHoldStart: () => {
      holdStarted = startDictationViaHotkey(c);
    },
    onHoldEnd: () => {
      // Only stop the dictation THIS hold started. If a meeting is recording,
      // startDictationViaHotkey returned false (idle-gated), so holdStarted is
      // false and this is a no-op — the meeting is untouched.
      if (holdStarted && c.orchestrator.state === 'recording') c.orchestrator.stop('user');
      holdStarted = false;
    },
    onDoubleTap: () => {
      startDictationViaHotkey(c);
    },
    onSingleTap: () => {
      stopIfActiveMode(c, 'dictation');
    },
  });
  return c.platform.hotkeys.registerPressRelease({
    hotkey,
    onPress: () => {
      if (!onboardingComplete) return;
      gesture.press();
    },
    onRelease: () => {
      if (!onboardingComplete) return;
      gesture.release();
    },
  });
}

/**
 * Meeting ("Capture notes") hotkey. Double-tap starts a meeting; single-tap
 * stops it; press-and-hold is intentionally inert (meetings are long-form, no
 * push-to-talk). Same shared guards as dictation, so it does nothing while a
 * dictation (hands-free or PTT) is recording.
 *
 * Only ever called for a concrete, non-Fn hotkey that doesn't collide with
 * dictation — the eligibility check lives in `registerMeetingHotkeyIfEligible`.
 */
function registerMeetingHotkey(c: ComposedApp, hotkey: Hotkey): () => void {
  const gesture = new HotkeyGestureRecognizer({
    onDoubleTap: () => {
      startMeetingViaHotkey(c);
    },
    onSingleTap: () => {
      stopIfActiveMode(c, 'meeting');
    },
  });
  return c.platform.hotkeys.registerPressRelease({
    hotkey,
    onPress: () => {
      if (!onboardingComplete) return;
      gesture.press();
    },
    onRelease: () => {
      if (!onboardingComplete) return;
      gesture.release();
    },
  });
}

/**
 * Register the meeting hotkey via uiohook iff it's eligible:
 *  - non-null (always true today — there's no blank state),
 *  - not Fn-only (Fn is driven by the Globe path, not uiohook),
 *  - not equal to dictation's effective hotkey (collision backstop; the
 *    capture UI already blocks this, but skipping here prevents a double-fire
 *    if a duplicate ever slips through, e.g. a hand-edited settings.json).
 * Returns the unregister fn, or null when not registered.
 */
function registerMeetingHotkeyIfEligible(
  c: ComposedApp,
  meeting: Hotkey | null,
  primary: Hotkey | null,
  logger: ComposedApp['logger'],
): (() => void) | null {
  if (!meeting) return null;
  if (isFnOnlyHotkey(meeting)) return null;
  if (meetingCollidesWithDictation(meeting, primary)) {
    logger.warn('meeting hotkey collides with dictation hotkey; skipping registration', {
      meeting,
    });
    return null;
  }
  return registerMeetingHotkey(c, meeting);
}

/**
 * Single source of truth for whether the Globe (Fn) CGEventTap should be
 * installed. The tap seizes the Globe key system-wide (it drops the keycode-179
 * Globe-action event and the Fn flagsChanged), so we only run it when Fn is
 * actually in use:
 *
 *   active = a hotkey capture is open
 *            OR (onboarding is complete AND Fn currently owns dictation/meeting)
 *
 * The capture clause is required because Fn is invisible to KeyboardEvent and
 * uiohook — the only way the picker can detect an Fn press is the tap forwarding
 * it, so the tap must run during capture even before Fn is committed. Outside
 * capture we never seize Fn unless the user has actually chosen it (and has
 * finished onboarding), so a brand-new user's Fn — and a non-Fn user's Fn —
 * keeps working in every other app.
 *
 * Idempotent: start()/stop() on the manager are no-ops when already in the
 * target state, so only a genuine ownership change causes a native start/stop.
 * Every site that can change one of the inputs (sign-in, wizard-complete,
 * settings hotkey change, capture begin/end, accessibility re-grant) calls this.
 */
function reconcileGlobeTap(): void {
  const globe = shell?.platform.globeKey;
  if (!globe) return; // non-darwin / addon missing
  const fnOwned = composedBindings
    ? resolveFnAssignment(composedBindings.primaryHotkey, composedBindings.meetingHotkey) !== null
    : false;
  const active = hotkeyCaptureWebContents !== null || (onboardingComplete && fnOwned);
  if (active) globe.start();
  else globe.stop();
}

// ─── Compose-bindings lifecycle ─────────────────────────────────────────────

function attachComposedBindings(c: ComposedApp, s: Shell): ComposedBindings {
  // ─── Meeting auto-stop watcher ───────────────────────────────────────────
  // Armed from the detection accept paths (Capture Notes button + silent
  // autoStart); stops the meeting once the detected app releases the mic. Reads
  // the process-level capture list from the activity monitor — the device-level
  // signal can't help here because our own audio-process keeps the mic "running
  // somewhere". No-op (never arms) when micActivity / listCaptureSources is
  // absent (non-darwin, older macOS, addon missing).
  const meetingAutoStop = new MeetingAutoStopController({
    listCaptureSources: () => c.platform.micActivity?.listCaptureSources?.() ?? null,
    onMeetingEnded: (sessionId) => {
      if (c.orchestrator.currentSessionId === sessionId) {
        c.orchestrator.stop('meeting_ended_external');
      }
    },
    clock: SystemClock,
    pollIntervalMs: 3_000,
    logger: c.logger,
  });

  // ─── TranscriptionUx ─────────────────────────────────────────────────────
  const transcriptionUx = new TranscriptionUx({
    store: c.jobStore,
    broadcastToHud: (state) => {
      if (!bridge) return;
      const targets: WebContents[] = [];
      if (hud) targets.push(hud.webContents());
      for (const w of BrowserWindow.getAllWindows()) targets.push(w.webContents);
      for (const wc of targets) {
        try {
          bridge.broadcast(wc, PUSH.TRANSCRIPTION_UI_STATE, state);
        } catch {
          /* renderer gone */
        }
      }
    },
    // Called once every chunk of the session has reached a terminal state.
    // Two jobs:
    //   1) Fire the meeting-summary call (no-op for dictation sessions).
    //   2) For dictation sessions, paste the FULL accumulated transcript
    //      once — V1's behavior. We don't paste per-chunk because
    //      mid-session pastes collide with the HUD's device-picker UI
    //      (Cmd-V eaten by the open dropdown) and with any other moment
    //      the user is interacting with the HUD. Pasting once at session
    //      end avoids the whole class of focus-timing bugs.
    onSessionProcessed: (sessionId) => {
      void fireSummary(sessionId);
      const session = c.jobStore.getSession(sessionId);
      if (session?.mode !== 'dictation') return;
      const detail = c.jobStore.getSessionWithTranscripts(sessionId);
      if (!detail) return;
      // Transcripts come back in chunk-idx order. Drop empties (VAD-skipped
      // chunks have text=''), join with spaces, paste once. The user sees
      // the same text appear that the Sessions tab also shows.
      const text = detail.transcripts
        .map((t) => t.text.trim())
        .filter((t) => t.length > 0)
        .join(' ');
      if (text.length > 0) {
        // We always write to clipboard FIRST (DarwinPasteService line 34),
        // then attempt the Cmd-V keystroke. When Accessibility is denied
        // (or the native paste fails for any other reason) we get back
        // `clipboardOnly: true` — the text is on the user's clipboard but
        // didn't paste into the active app. Surface a brief HUD toast so
        // the user knows the text is there and they should ⌘V manually.
        void s.platform.paste.paste(text).then((r) => {
          if (!r.clipboardOnly) return;
          if (!bridge || !hud) return;
          try {
            bridge.broadcast(hud.webContents(), PUSH.HUD_CLIPBOARD_TOAST, {});
          } catch {
            /* HUD torn down */
          }
        });
      }
    },
  });

  // ─── Configurable hotkeys (dictation + meeting) ──────────────────────────
  const { primary, meeting } = c.settings.load().settings.hotkeys;
  // Dictation registers via uiohook only when it's a concrete non-Fn combo;
  // a null/Fn-only dictation hotkey is driven by the Globe path below.
  const primaryUnreg =
    primary && !isFnOnlyHotkey(primary) ? registerPrimaryHotkey(c, primary) : null;
  // Meeting registers via uiohook when concrete, non-Fn, and non-colliding;
  // an Fn-only meeting hotkey is driven by the Globe path below.
  const meetingUnreg = registerMeetingHotkeyIfEligible(c, meeting, primary, c.logger);
  // The Fn emoji/symbols panel is suppressed in the Globe CGEventTap (drops the
  // keycode-179 Globe-action event), not via the system preference. Run the
  // one-time migration that hands back any AppleFnUsageType value older builds
  // stamped, so users who still show "Do Nothing" get their setting restored.
  migrateOffFnUsagePref({ globalDb: s.globalDb, logger: s.logger });

  // ─── Globe (Fn) key ──────────────────────────────────────────────────────
  // One physical key, routed to whichever mode currently owns Fn. Two gesture
  // recognizers (dictation + meeting) share the same shared start/stop helpers,
  // so the cross-mode lockout holds on the Fn path too.
  let globeKeyDispose: (() => void) | null = null;
  let resetGlobeGestures: () => void = () => {};
  if (s.platform.globeKey) {
    const globe = s.platform.globeKey;
    let globeHoldStarted = false;
    const dictationGesture = new HotkeyGestureRecognizer({
      onHoldStart: () => {
        globeHoldStarted = startDictationViaHotkey(c);
      },
      onHoldEnd: () => {
        if (globeHoldStarted && c.orchestrator.state === 'recording') c.orchestrator.stop('user');
        globeHoldStarted = false;
      },
      onDoubleTap: () => {
        startDictationViaHotkey(c);
      },
      onSingleTap: () => {
        stopIfActiveMode(c, 'dictation');
      },
    });
    const meetingGesture = new HotkeyGestureRecognizer({
      onDoubleTap: () => {
        startMeetingViaHotkey(c);
      },
      onSingleTap: () => {
        stopIfActiveMode(c, 'meeting');
      },
    });
    resetGlobeGestures = () => {
      dictationGesture.dispose();
      meetingGesture.dispose();
      globeHoldStarted = false;
    };
    // Which mode Fn drives RIGHT NOW. Read live from composedBindings (updated
    // on every SETTINGS_SET) so a Settings change takes effect without a
    // restart; fall back to the attach-time values before composedBindings is
    // assigned. `null` means neither mode is on Fn → Globe is suppressed.
    const fnTarget = (): 'dictation' | 'meeting' | null =>
      resolveFnAssignment(
        composedBindings ? composedBindings.primaryHotkey : primary,
        composedBindings ? composedBindings.meetingHotkey : meeting,
      );
    // Latch the recognizer a press routed to, so the matching release goes to
    // the SAME one even if the assignment flips mid-press.
    let routed: 'dictation' | 'meeting' | null = null;
    // Don't start here — reconcileGlobeTap() (called by swapComposedTo after
    // this attach, and on every relevant transition) decides whether the tap
    // should run based on onboarding + Fn-ownership + capture state. Capture the
    // unsubscribe handles so detach can remove these closures; otherwise each
    // sign-in would stack another set of stale handlers on the shared manager.
    const unsubPress = globe.onPress(() => {
      if (hotkeyCaptureWebContents && bridge) {
        try {
          bridge.broadcast(hotkeyCaptureWebContents, PUSH.HOTKEY_CAPTURE_KEY, {
            kind: 'down',
            code: 'Fn',
          });
        } catch {
          /* renderer torn down */
        }
        return;
      }
      if (!onboardingComplete) return;
      routed = fnTarget();
      if (routed === 'dictation') dictationGesture.press();
      else if (routed === 'meeting') meetingGesture.press();
    });
    const unsubRelease = globe.onRelease(() => {
      if (hotkeyCaptureWebContents && bridge) {
        try {
          bridge.broadcast(hotkeyCaptureWebContents, PUSH.HOTKEY_CAPTURE_KEY, {
            kind: 'up',
            code: 'Fn',
          });
        } catch {
          /* renderer torn down */
        }
        return;
      }
      if (!onboardingComplete) return;
      if (routed === 'dictation') dictationGesture.release();
      else if (routed === 'meeting') meetingGesture.release();
      routed = null;
    });
    globeKeyDispose = () => {
      unsubPress();
      unsubRelease();
      globe.stop();
    };
  }

  // ─── Power monitor ───────────────────────────────────────────────────────
  const power = new PowerMonitorAdapter({
    powerMonitor,
    orchestrator: c.orchestrator,
    store: c.jobStore,
    logger: c.logger,
  });
  power.onResumePrompt((e) => {
    // In-app resume prompt: show the HUD's resume banner instead of a macOS
    // system notification. "Resume" comes back via RESUME_ACCEPT (resumes the
    // same session); "End" / 60s timeout via RESUME_DECLINE (ends it).
    //
    // Always arm the safety timer first, even if the HUD is missing: if no
    // banner ever shows (HUD torn down), the user can't decline, so this is
    // the only thing that keeps the session from lingering in paused_by_sleep
    // until the next app launch's recovery sweep.
    armSleepResumeSafetyTimer(e.sessionId, e.remainingMs);
    if (!bridge || !hud) return;
    try {
      bridge.broadcast(hud.webContents(), PUSH.RESUME_PROMPT, { sessionId: e.sessionId });
      hud.revealOnActiveDisplay();
    } catch {
      /* HUD torn down */
    }
  });

  // ─── Meeting auto-detection ──────────────────────────────────────────────
  if (c.meetingDetection) {
    c.meetingDetection.onMeetingDetected((evt) => {
      const cfg = c.settings.load().settings;
      // Stash the detected source so the accept path (autoStart below, or a
      // later MEETING_ACCEPT) can arm the auto-stop watcher against this app.
      detectedSourceByPrompt.set(evt.promptId, {
        bundleId: evt.sourceBundleId,
        pid: evt.sourcePid,
      });
      // autoStart path: skip the notification, start recording silently.
      // Tracked via the existing outcome event, NOT 'meeting_notification_shown'
      // (which would lie — no notification was ever shown).
      if (cfg.meetingDetection.autoStart) {
        if (!ensureMicGrantedOrBanner('meeting')) return;
        const sessionId = c.orchestrator.startMeeting();
        detectedSourceByPrompt.delete(evt.promptId);
        if (evt.sourceBundleId) {
          meetingAutoStop.arm({ sessionId, bundleId: evt.sourceBundleId, pid: evt.sourcePid });
        }
        c.meetingDetection?.recordOutcome(evt.promptId, 'accepted');
        c.analytics.track('meeting_notification_outcome', { action: 'accepted' });
        hud?.revealOnActiveDisplay();
        return;
      }
      // Notifications master switch (gates ALL in-app banners). When off,
      // suppress the meeting-detection toast — detection still runs + logs, but
      // the user opted out of the prompt. (Calendar reminders are gated at
      // their source in CalendarSyncService for the same switch.)
      if (!cfg.notifications.enabled) return;
      // Normal path: add a meeting-detection card to the notification stack.
      // The user's choice comes back via MEETING_ACCEPT / MEETING_DISMISS; the
      // 60 s auto-dismiss is owned here (NotificationCenter timer) and records
      // a 'timed_out' outcome. This replaces the old macOS system notification.
      notificationCenter?.upsertMeetingDetected(
        {
          promptId: evt.promptId,
          sourceName: evt.sourceName,
          sourceBundleId: evt.sourceBundleId,
        },
        {
          autoDismissMs: MEETING_DETECTION_AUTO_DISMISS_MS,
          onAutoDismiss: () => {
            detectedSourceByPrompt.delete(evt.promptId);
            c.meetingDetection?.recordOutcome(evt.promptId, 'timed_out');
            c.analytics.track('meeting_notification_outcome', { action: 'timed_out' });
          },
        },
      );
      c.analytics.track('meeting_notification_shown', { trigger: 'mic_activity' });
    });
  }

  // ─── Calendar reminders → notification stack ──────────────────────────────
  // Independent of meeting auto-detection (calendarSync always exists). When a
  // reminder is due, add/replace a calendar card; on reminder_expired (event
  // cancelled/removed while still future), pull it.
  const reminderDueUnsub = c.calendarSync.onReminderDue((evt) => {
    // No notifications-master-switch check here: CalendarSyncService gates
    // firing at the source (so it can re-fire on re-enable). reminder_due only
    // reaches us when notifications are on.
    notificationCenter?.upsertCalendarReminder(
      {
        eventId: evt.eventId,
        title: evt.title,
        startMs: evt.startMs,
        endMs: evt.endMs,
        meetUrl: evt.meetUrl,
        platform: evt.platform,
      },
      {
        // Keep the card up until ~2 min after start (join grace), then expire.
        autoDismissMs: Math.max(0, evt.startMs + CALENDAR_JOIN_GRACE_MS - Date.now()),
        onAutoDismiss: () => {
          c.analytics.track('calendar_notification_outcome', { action: 'expired' });
        },
      },
    );
    c.analytics.track('calendar_notification_shown', {
      platform: evt.platform ?? 'none',
      has_link: evt.meetUrl !== null,
    });
  });
  const reminderExpiredUnsub = c.calendarSync.onReminderExpired((eventId) => {
    // The event was cancelled / removed while still future → pull its card.
    notificationCenter?.removeCalendarByEventId(eventId);
  });
  const calendarReminderUnsub = () => {
    reminderDueUnsub();
    reminderExpiredUnsub();
  };

  // ─── Calendar sync: refresh on wake (OS timers drift during sleep) ────────
  const onPowerResume = () => c.calendarSync.checkNow('wake');
  powerMonitor.on('resume', onPowerResume);
  const calendarPowerUnsub = () => powerMonitor.off('resume', onPowerResume);

  // ─── Dictation 5-min cap → HUD banner ────────────────────────────────────
  // Orchestrator fires this when its setTimeout(DICTATION_HARD_CAP_MS)
  // expires. We just route the sessionId into TranscriptionUx; that
  // state-machine flip pushes TRANSCRIPTION_UI_STATE to the HUD which
  // renders the DictationLimitBanner.
  c.orchestrator.onDictationLimitReached(({ sessionId }) => {
    transcriptionUx.onDictationLimitReached(sessionId);
  });

  // ─── Meeting 15-hour cap → HUD banner ────────────────────────────────────
  // Orchestrator fires this when its meeting hard-cap timer expires (it has
  // already stopped the session). Route the sessionId into TranscriptionUx;
  // that flip pushes TRANSCRIPTION_UI_STATE to the HUD which renders the
  // MeetingLimitBanner. The stopped meeting's chunks transcribe + its summary
  // auto-fires through the normal stop path, unaffected by the banner.
  c.orchestrator.onMeetingLimitReached(({ sessionId }) => {
    transcriptionUx.onMeetingLimitReached(sessionId);
  });

  // ─── Device-lost broadcast ───────────────────────────────────────────────
  c.orchestrator.onDeviceLost(({ sessionId, mode, reason }) => {
    let devices: ReadonlyArray<{
      id: string;
      name: string;
      isDefault: boolean;
      kind: 'built_in' | 'bluetooth' | 'usb' | 'other';
    }> = [];
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const native = require('@twinmind/coreaudio-darwin') as {
        listInputDevices?: () => typeof devices;
      };
      devices = typeof native.listInputDevices === 'function' ? native.listInputDevices() : [];
    } catch {
      /* native not loaded */
    }
    if (!bridge) return;
    const payload = {
      sessionId,
      mode,
      lastDeviceLabel: null,
      reason,
      devices,
    };
    if (hud) {
      try {
        bridge.broadcast(hud.webContents(), PUSH.MIC_DEVICE_LOST, payload);
      } catch {
        /* HUD torn down */
      }
    }
    for (const win of BrowserWindow.getAllWindows()) {
      try {
        bridge.broadcast(win.webContents, PUSH.MIC_DEVICE_LOST, payload);
      } catch {
        /* renderer torn down */
      }
    }
  });

  // ─── Upload queue listeners ──────────────────────────────────────────────
  const onChunkCompleted = (e: {
    sessionId: string;
    chunkId: string;
    segment: { text: string };
  }) => {
    transcriptionUx.onChunkCompleted(e.chunkId);
    // Auto-fire summary on every chunk completion. fireSummary is idempotent
    // (guards: already_pending, already_completed, chunks_in_flight,
    // no_transcript_text), so it only does work on the last in-flight chunk
    // — same effective semantics as TranscriptionUx.onSessionProcessed.
    //
    // Why this is needed in addition to onSessionProcessed: that path only
    // fires for sessions in `processingSessions`, which is populated only by
    // the live-recording stop path. Crash-recovered sessions — whose orphan
    // PCM was re-encoded on launch and whose chunks transcribe AFTER startup
    // — never enter processingSessions, so before this hook, their summary
    // never fired automatically (had to be clicked manually). The
    // post-recovery startup scan in swapComposedTo only catches sessions
    // whose transcripts already exist; recovered-then-transcribed needs
    // this per-chunk hook to land.
    void fireSummary(e.sessionId);

    // Sibling sweep: if this chunk's session has any sibling chunks stuck
    // in 'uploading' (orphaned by an earlier in-process crash mid-upload),
    // reset them to 'captured' so the upload queue picks them up. Gated
    // to non-active sessions and chunks older than the upload-fetch
    // timeout (30 s) so we never race a live upload.
    //
    // Why this is needed despite startup recovery already resetting all
    // 'uploading' rows: the user may keep the app running for hours
    // between launches. Without this hook, a crash-recovered session
    // whose orphan chunk completes successfully would still leave the
    // sibling stuck-uploading chunk perma-blocking summary until the
    // next app restart. This event-driven path closes that loop in
    // real time.
    try {
      const recovered = c.jobStore.resetStuckUploadingForEndedSession(
        e.sessionId,
        STUCK_UPLOADING_RECOVER_THRESHOLD_MS,
      );
      if (recovered > 0) {
        c.logger.info('reset stuck uploading siblings via chunk_completed', {
          sessionId: e.sessionId,
          count: recovered,
        });
      }
    } catch (err) {
      // Defensive — a sweep failure must not break the chunk_completed
      // pipeline (transcript broadcast, dictation paste, etc).
      c.logger.warn('sibling-sweep failed', {
        sessionId: e.sessionId,
        message: err instanceof Error ? err.message : String(err),
      });
    }

    if (e.segment.text.trim() === '') return;
    const chunk = c.jobStore.getChunk(e.chunkId);
    if (!chunk) return;
    // NB: dictation auto-paste happens once at session-end via
    // TranscriptionUx.onSessionProcessed, NOT here. Per-chunk paste broke
    // for multi-chunk dictation (device-loss resume, long constant
    // dictation) because mid-session Cmd-V races the HUD's device-picker
    // dropdown and lands nowhere visible.
    if (bridge) {
      const payload = {
        sessionId: e.sessionId,
        chunkId: e.chunkId,
        source: chunk.source,
        startMs: chunk.start_ms,
        endMs: chunk.end_ms,
        text: e.segment.text,
      };
      for (const win of BrowserWindow.getAllWindows()) {
        try {
          bridge.broadcast(win.webContents, PUSH.TRANSCRIPT_SEGMENT, payload);
        } catch {
          /* renderer gone */
        }
      }
      if (hud) {
        try {
          bridge.broadcast(hud.webContents(), PUSH.TRANSCRIPT_SEGMENT, payload);
        } catch {
          /* HUD gone */
        }
      }
    }
  };
  const onChunkFailedPermanent = (e: { chunkId: string; errorClass: string }) => {
    transcriptionUx.onChunkFailedPermanent(e.chunkId, e.errorClass);
  };
  c.uploadQueue.on('chunk_completed', onChunkCompleted);
  c.uploadQueue.on('chunk_failed_permanent', onChunkFailedPermanent);

  // ─── Orchestrator chunk_persisted → drain HUD + broadcast VAD-skip ───────
  // Two jobs:
  //   1. Drain the HUD's processing set for VAD-skipped chunks (UploadQueue
  //      never fires chunk_completed for them since they bypass the upload
  //      path). Sourced from the orchestrator's post-closeChunk emission
  //      instead of from main's audioLink listener, which used to race the
  //      orchestrator and read the DB before the row existed.
  //   2. Broadcast TRANSCRIPT_SEGMENT for VAD-skipped chunks so SessionDetail
  //      / dictation tile views refetch and the chunk shows up immediately
  //      (with its empty transcript + HH:MM label). Voiced chunks are at
  //      state='captured' here — their broadcast fires later from
  //      onChunkCompleted with the actual text, so we deliberately skip
  //      them in this branch to avoid an empty-text segment racing the
  //      eventual transcript-carrying one.
  const chunkPersistedDispose = c.orchestrator.onChunkPersisted(({ sessionId, chunkId }) => {
    transcriptionUx.onChunkPersisted(sessionId);
    const chunk = c.jobStore.getChunk(chunkId);
    if (!chunk || chunk.state !== 'completed') return;
    // VAD-skipped chunk: empty payload triggers `useSession` / `useDictations`
    // to refetch — they just check `e.sessionId === sessionId` and reload,
    // they don't render the segment text directly.
    if (!bridge) return;
    const payload = {
      sessionId,
      chunkId,
      source: chunk.source,
      startMs: chunk.start_ms,
      endMs: chunk.end_ms,
      text: '',
    };
    for (const win of BrowserWindow.getAllWindows()) {
      try {
        bridge.broadcast(win.webContents, PUSH.TRANSCRIPT_SEGMENT, payload);
      } catch {
        /* renderer gone */
      }
    }
  });

  // ─── Orchestrator state listener (broadcasts recording state) ────────────
  let prevSnap: { sessionId: string | null; elapsedMs: number } | null = null;
  const stateListener = (snap: { sessionId: string | null; elapsedMs: number }) => {
    if (bridge && composed) broadcastRecordingState(bridge, composed);
    if (prevSnap?.sessionId && snap.sessionId === null) {
      transcriptionUx.onRecordingStopped(prevSnap.sessionId, prevSnap.elapsedMs);
    }
    // Keep the auto-stop watcher in lockstep with the live session: pauses it on
    // sleep/device-loss (sessionId → null), resumes it when the SAME session
    // returns, and clears it when a different recording takes over.
    meetingAutoStop.notifyActiveSession(snap.sessionId);
    prevSnap = { sessionId: snap.sessionId, elapsedMs: snap.elapsedMs };
  };
  c.orchestrator.on('state_changed', stateListener);

  return {
    transcriptionUx,
    primaryHotkey: primary,
    primaryHotkeyUnregister: primaryUnreg,
    meetingHotkey: meeting,
    meetingHotkeyUnregister: meetingUnreg,
    globeKeyDispose,
    resetGlobeGestures,
    powerDispose: () => power.destroy(),
    calendarReminderUnsub,
    calendarPowerUnsub,
    // orchestrator + uploadQueue listeners die with the composed app:
    // composed.shutdown() stops the queue (drains in-flight + halts dispatch)
    // and the orchestrator becomes inert once its store is closed. We don't
    // remove the listeners explicitly because the underlying EventEmitter
    // shapes don't expose `off` — and the references are GC'd with composed.
    orchestratorStateDispose: () => {
      /* tied to composed.shutdown */
      void stateListener;
    },
    uploadQueueDispose: () => {
      /* tied to composed.shutdown */
      void onChunkCompleted;
      void onChunkFailedPermanent;
    },
    chunkPersistedDispose,
    meetingAutoStop,
  };
}

function detachComposedBindings(b: ComposedBindings): void {
  b.primaryHotkeyUnregister?.();
  b.meetingHotkeyUnregister?.();
  b.globeKeyDispose?.();
  b.powerDispose();
  b.calendarReminderUnsub();
  b.calendarPowerUnsub();
  // Clear any calendar cards tied to the outgoing user so they don't linger
  // across a sign-out / user switch.
  notificationCenter?.clearCalendarCards();
  b.orchestratorStateDispose();
  b.uploadQueueDispose();
  b.chunkPersistedDispose();
  // Tear down the auto-stop timer + target so it can't fire against a new user's
  // session, and drop any stashed detected-source entries from the old user.
  b.meetingAutoStop.dispose();
  detectedSourceByPrompt.clear();
}

/**
 * Tear down the current composed (if any) and start a fresh one for `userId`.
 * Used both at startup (if already authenticated) and on auth-state changes.
 */
async function swapComposedTo(userId: string | null): Promise<void> {
  const s = requireShell();
  if (composedBindings) {
    detachComposedBindings(composedBindings);
    composedBindings = null;
  }
  if (composed) {
    try {
      await composed.shutdown();
    } catch (err) {
      s.logger.warn('composed shutdown threw', {
        message: err instanceof Error ? err.message : String(err),
      });
    }
    composed = null;
  }
  // NOTE: nothing to do here for the Fn emoji panel. We no longer touch
  // AppleFnUsageType at all — the panel is suppressed in the Globe CGEventTap
  // (drops the keycode-179 Globe-action event), so there is no system
  // preference to set on sign-in or restore on sign-out.
  if (userId !== null) {
    composed = await s.composeForUser(userId);
    composedBindings = attachComposedBindings(composed, s);
    // Install the Globe tap iff this user actually owns Fn (and onboarding is
    // done). A non-Fn user's tap stays off — signing in does not seize Fn.
    reconcileGlobeTap();
    if (composed.meetingDetection) {
      micMonitorStatus.serviceStarted = true;
      micMonitorStatus.serviceStartedAt = Date.now();
      composed.logger.info('meeting_detection_service_started');
    }
    // Post-recovery: any meeting that ended with transcripts but no summary
    // (crash mid-summary, or crash before summary ever fired) auto-fires
    // now so the user doesn't have to click Generate summary manually.
    // fireSummary is idempotent. The upload queue's onSessionProcessed
    // hook covers the case where orphan chunks need to transcribe first —
    // summary fires automatically when their state reaches `completed`.
    //
    // Run sequentially with `await` (not `void` / parallel) — if recovery
    // finds 10+ candidates, a parallel burst would slam the summary
    // endpoint and starve the user's main-thread network bandwidth on
    // startup. Each fireSummary is fast when it's a no-op (the guards
    // short-circuit) and slow only when a real network call happens,
    // so serial is the right pace.
    const candidates = composed.jobStore.findMeetingsNeedingSummary();
    if (candidates.length > 0) {
      composed.logger.info('post-recovery auto-summary queued', {
        count: candidates.length,
      });
      void (async () => {
        for (const session of candidates) {
          await fireSummary(session.id);
        }
      })();
    }
  }
}

// ─── Broadcast helpers ──────────────────────────────────────────────────────

function broadcastRecordingState(b: IpcBridgeMain, c: ComposedApp): void {
  const snap = c.orchestrator.snapshot();
  const targets: WebContents[] = [
    ...BrowserWindow.getAllWindows().map((w) => w.webContents),
  ];
  if (hud) targets.push(hud.webContents());
  for (const wc of targets) {
    try {
      b.broadcast(wc, PUSH.RECORDING_STATE, {
        state: snap.state === 'idle' ? 'ended' : snap.state,
        mode: snap.mode,
        ...(snap.sessionId ? { sessionId: snap.sessionId } : {}),
        elapsedMs: snap.elapsedMs,
      });
    } catch {
      /* renderer gone */
    }
  }
}

function broadcastHotkeyChanged(primary: Hotkey | null, meeting: Hotkey | null): void {
  if (!bridge) return;
  const payload = { primary, meeting };
  const targets: WebContents[] = [];
  if (hud) targets.push(hud.webContents());
  for (const w of BrowserWindow.getAllWindows()) targets.push(w.webContents);
  for (const wc of targets) {
    try {
      bridge.broadcast(wc, PUSH.HOTKEY_CHANGED, payload);
    } catch {
      /* renderer gone */
    }
  }
}

/**
 * Single applier for the "hide the floating button" preference, shared by the
 * tray checkbox and the Settings toggle (HUD_VISIBILITY_SET). Persists the
 * machine-scoped flag, applies it to the live HUD window, refreshes the tray
 * checkmark, and broadcasts the change so the OTHER surface (whichever didn't
 * originate it) updates without polling. Idempotent at the GlobalDb level.
 */
function applyFloatingButtonHidden(hidden: boolean): void {
  requireShell().globalDb.setFloatingButtonHidden(hidden);
  hud?.setUserHidden(hidden);
  tray?.refreshMenu();
  broadcastFloatingButtonHidden(hidden);
}

function broadcastFloatingButtonHidden(hidden: boolean): void {
  if (!bridge) return;
  for (const w of BrowserWindow.getAllWindows()) {
    try {
      bridge.broadcast(w.webContents, PUSH.HUD_VISIBILITY_CHANGED, { hidden });
    } catch {
      /* renderer gone */
    }
  }
}

function broadcastSummaryState(
  sessionId: string,
  status: 'pending' | 'completed' | 'failed',
  summaryId?: string,
  title?: string,
): void {
  if (!bridge) return;
  const payload: { sessionId: string; status: typeof status; summaryId?: string; title?: string } =
    { sessionId, status };
  if (summaryId) payload.summaryId = summaryId;
  if (title) payload.title = title;
  const targets: WebContents[] = [];
  if (hud) targets.push(hud.webContents());
  for (const w of BrowserWindow.getAllWindows()) targets.push(w.webContents);
  for (const wc of targets) {
    try {
      bridge.broadcast(wc, PUSH.SUMMARY_STATE_CHANGED, payload);
    } catch {
      /* renderer gone */
    }
  }
}

/**
 * Fire a per-meeting summary call. Idempotent: skips when the session
 * doesn't exist, isn't a meeting, has no end time, or is already pending /
 * completed. Used by both the auto-trigger (after all chunks land) and the
 * SESSION_RETRY_SUMMARY IPC.
 */
async function fireSummary(sessionId: string): Promise<void> {
  if (!composed || !shell) return;
  const logger = shell.logger;
  const session = composed.jobStore.getSession(sessionId);
  if (!session) {
    logger.info('summary skipped', { sessionId, reason: 'session_missing' });
    return;
  }
  if (session.mode !== 'meeting') {
    logger.info('summary skipped', { sessionId, reason: 'not_meeting' });
    return;
  }
  if (session.ended_at == null) {
    logger.info('summary skipped', { sessionId, reason: 'not_ended' });
    return;
  }
  if (session.summary_status === 'completed') {
    logger.info('summary skipped', { sessionId, reason: 'already_completed' });
    return;
  }
  if (session.summary_status === 'pending') {
    logger.info('summary skipped', { sessionId, reason: 'already_pending' });
    return;
  }
  // Defer when chunks are still uploading — summarizing now would give a
  // partial transcript. The onSessionProcessed hook will re-fire summary
  // once the last chunk reaches a terminal state.
  if (composed.jobStore.sessionHasInFlightChunks(sessionId)) {
    logger.info('summary skipped', { sessionId, reason: 'chunks_in_flight' });
    return;
  }
  // Don't fire when there's no transcript text. Distinct from "has any
  // completed chunk" — VAD-skipped chunks reach state=completed with
  // text=''. Without this check, an all-silent meeting POSTs an empty
  // body and the backend LLM call 500s.
  if (!composed.jobStore.sessionHasTranscribedText(sessionId)) {
    logger.info('summary skipped', { sessionId, reason: 'no_transcript_text' });
    return;
  }

  composed.jobStore.setSummaryPending(sessionId, Date.now());
  broadcastSummaryState(sessionId, 'pending');

  try {
    const result = await composed.summaryClient.requestSummary({
      sessionId,
      startedAt: session.started_at,
      endedAt: session.ended_at,
    });
    composed.jobStore.setSummaryCompleted(sessionId, result.summaryId, Date.now());

    // Apply the backend-suggested title only when the session has no title
    // yet — once the user has edited it, we never overwrite. Re-read the
    // session row (not the cached `session` variable above) because the
    // user might have set a title while the summary call was in flight.
    let appliedTitle: string | undefined;
    if (result.title && result.title.trim().length > 0) {
      const current = composed.jobStore.getSession(sessionId);
      if (current && current.title === null) {
        const cleaned = result.title.trim();
        composed.jobStore.updateSessionTitle(sessionId, cleaned);
        appliedTitle = cleaned;
      }
    }
    broadcastSummaryState(sessionId, 'completed', result.summaryId, appliedTitle);
  } catch (err) {
    composed.jobStore.setSummaryFailed(sessionId);
    const message = err instanceof Error ? err.message : String(err);
    shell.logger.warn('summary request failed', { sessionId, message });
    composed.analytics.track('error_occurred', {
      type: 'summary_request',
      sessionId,
      message: message.slice(0, 200),
    });
    broadcastSummaryState(sessionId, 'failed');
  }
}

/**
 * Broadcast the latest accessibility-grant state to every renderer. Called
 * by the AccessibilityWatcher on transitions; the HUD shows / clears a
 * banner so the user knows Fn + hotkeys won't work without Accessibility.
 */
function broadcastAccessibilityLost(granted: boolean): void {
  if (!bridge) return;
  const payload = { granted };
  const targets: WebContents[] = [];
  if (hud) targets.push(hud.webContents());
  for (const w of BrowserWindow.getAllWindows()) targets.push(w.webContents);
  for (const wc of targets) {
    try {
      bridge.broadcast(wc, PUSH.ACCESSIBILITY_LOST, payload);
    } catch {
      /* renderer gone */
    }
  }
}

function broadcastAuthState(): void {
  if (!bridge || !shell) return;
  const payload = shell.authProvider.getViewState();
  const targets: WebContents[] = [];
  if (hud) targets.push(hud.webContents());
  for (const w of BrowserWindow.getAllWindows()) targets.push(w.webContents);
  for (const wc of targets) {
    try {
      bridge.broadcast(wc, PUSH.AUTH_STATE_CHANGED, payload);
    } catch {
      /* renderer gone */
    }
  }
}

/**
 * Broadcast the latest update-service state to every renderer. Called both
 * from UpdateService's onStateChange callback and from did-finish-load on
 * the main window so a freshly-opened renderer can seed its UI without
 * waiting for the next transition.
 */
function broadcastUpdateState(): void {
  if (!bridge || !updateService) return;
  const payload = updateService.getState();
  const targets: WebContents[] = [];
  for (const w of BrowserWindow.getAllWindows()) targets.push(w.webContents);
  for (const wc of targets) {
    try {
      bridge.broadcast(wc, PUSH.UPDATE_STATE_CHANGED, payload);
    } catch {
      /* renderer gone */
    }
  }
}

/**
 * Wire `globalThis.__e2e` for Playwright specs. Only runs when
 * `TWINMIND_E2E=1`. Playwright drives the app via
 * `electronApp.evaluate(cb)` which executes `cb` inside main, so the hook
 * just needs to live on the main-process global.
 *
 * Intentionally avoids new IPC channels (no zod schemas to maintain, no risk
 * of a test channel slipping into prod) — everything routes through the
 * already-built shell / composed objects.
 */
function registerE2eHooksIfEnabled(): void {
  if (process.env.TWINMIND_E2E !== '1') return;
  if (!shell) return;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { FakePermissionService } = require('@platform/test/FakePermissionService') as typeof import('@platform/test/FakePermissionService');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { FakePasteService } = require('@platform/test/FakePasteService') as typeof import('@platform/test/FakePasteService');
  const perms = shell.platform.permissions as InstanceType<typeof FakePermissionService>;
  const paste = shell.platform.paste as InstanceType<typeof FakePasteService>;
  const g = globalThis as unknown as { __e2e?: unknown };
  g.__e2e = {
    permissions: perms,
    paste,
    getLastAuthBrowserUrl(): string | null {
      return (globalThis as unknown as { __e2eLastAuthBrowserUrl?: string | null })
        .__e2eLastAuthBrowserUrl ?? null;
    },
    clearLastAuthBrowserUrl(): void {
      (globalThis as unknown as { __e2eLastAuthBrowserUrl?: string | null })
        .__e2eLastAuthBrowserUrl = null;
    },
    deliverAuthCallback(url: string): void {
      routeAuthCallback(url);
    },
    /**
     * Mark onboarding as completed without driving the wizard UI. Used by
     * specs that care about post-wizard flows (Settings, recording) but not
     * about the wizard itself.
     */
    completeWizard(): void {
      if (!shell) throw new Error('completeWizard: shell not ready');
      shell.globalDb.setOnboardingCompletedAt(Date.now());
      onboardingComplete = true;
      reconcileGlobeTap();
    },
    /**
     * Force the UpdateService into `ready` state so the renderer's
     * UpdateBanner mounts. e2e launches via `_electron.launch` are NOT
     * packaged (`app.isPackaged === false`), so the real
     * `electron-updater` path is `disabled` and never fires
     * `update-downloaded`. We reach into the service's private
     * `transition` (TypeScript-private; not enforced at runtime) and push
     * the state directly, then broadcast it through the existing IPC pipe
     * so renderers see it the same way they would in production.
     */
    forceUpdateReady(version: string): void {
      if (!updateService) throw new Error('forceUpdateReady: updateService not ready');
      (updateService as unknown as {
        transition: (p: {
          phase: string;
          version: string | null;
          progressPercent: number | null;
          error: null;
        }) => void;
      }).transition({
        phase: 'ready',
        version,
        progressPercent: null,
        error: null,
      });
      broadcastUpdateState();
    },
    diagnostics() {
      const authView = shell!.authProvider.getViewState();
      const orchSnap = composed?.orchestrator.snapshot() ?? {
        state: 'idle' as const,
        mode: 'idle' as const,
        sessionId: null,
        elapsedMs: 0,
      };
      return {
        auth: {
          isAuthenticated: authView.isAuthenticated,
          userId: authView.user?.id ?? null,
          userEmail: authView.user?.email ?? null,
        },
        orchestrator: {
          state: orchSnap.state,
          mode: orchSnap.mode,
          sessionId: orchSnap.sessionId,
        },
        permissions: perms.snapshot(),
        composedUserId: composed?.userId ?? null,
      };
    },
  };
  console.info('[main] e2e hooks registered (TWINMIND_E2E=1)');
}

// ─── App lifecycle ──────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  // 1. audio-process + platform
  const spawned = spawnAudioProcess();
  audioProcessHandle = spawned.child;
  audioPort = spawned.port;
  const audioLink = makeAudioLink(audioPort);
  const platform = buildPlatformServices();

  // Surface audio-process events.
  audioLink.on((msg) => {
    if (msg.type === 'device_change') {
      (platform.deviceMonitor as DarwinDeviceMonitor).emit({
        kind: 'other',
        label: msg.label,
        noDevice: false,
      });
      return;
    }
    if (msg.type === 'amplitude_sample') {
      if (hud && bridge) {
        try {
          bridge.broadcast(hud.webContents(), PUSH.AMPLITUDE_SAMPLE, {
            value: msg.value,
            audioClockMs: msg.audioClockMs,
          });
        } catch {
          /* HUD gone */
        }
      }
      return;
    }
    // NB: chunk_closed used to call transcriptionUx.onChunkPersisted from
    // here, but this listener registers BEFORE the orchestrator's audioLink
    // listener, so getChunk ran before ChunkWriter.closeChunk had inserted
    // the row — the notification was silently dropped. For VAD-skipped
    // chunks (which never fire chunk_completed via UploadQueue) that meant
    // the HUD waited the full PROCESSING_WATCHDOG_MS before draining. The
    // orchestrator now emits its own 'chunk_persisted' event AFTER
    // closeChunk's async write completes; main subscribes inside
    // attachComposedBindings (search 'chunkPersistedDispose').
    // NB: a 'mic_rebound' message (native auto-switched the input device
    // mid-recording) used to pop a "Microphone changed" system notification
    // here. Dropped during the in-app-notification migration — recording
    // visibly continues on the HUD waveform, so the notice was low-value and
    // not worth its own in-app surface. The native rebind itself is unaffected.
  });

  // 2. Build the shell.
  shell = buildShell({ audioLink, platform, appVersion: app.getVersion() });
  shell.platform.deviceMonitor.start();

  // Surface any native-addon load failure that happened in
  // buildPlatformServices (which runs before shell exists). Stored in
  // module-level micMonitorStatus and emitted now that analytics is
  // available. Fires once per launch when the addon couldn't load —
  // useful for spotting ABI mismatches and packaging regressions.
  if (micMonitorStatus.monitorLoadError) {
    shell.analytics.track('error_occurred', {
      type: 'native_addon_load',
      addon: 'mic_activity_monitor',
      message: micMonitorStatus.monitorLoadError.slice(0, 200),
    });
  }

  // 2a. Accessibility watcher. Polls TCC trust state every ~1.5s and reacts
  // to transitions. Critical for the system-freeze fix: when the user
  // revokes Accessibility mid-session, we proactively stop the Globe-key
  // CGEventTap and uiohook before either can wedge under an untrusted
  // process, then push a banner to the HUD. Re-grant restarts both
  // without an app restart. Darwin-only — the watcher is a no-op observer
  // on other platforms but constructing it is still safe.
  if (process.platform === 'darwin') {
    accessibilityWatcher = new AccessibilityWatcher();
    accessibilityWatcher.onChange((granted) => {
      if (!shell) return;
      shell.logger.info('accessibility grant changed', { granted });
      if (granted) {
        // Re-grant: reconcile the Globe tap rather than starting it
        // unconditionally — it should come back only if Fn is actually owned
        // (or a capture is open), so we don't re-seize Fn for a non-Fn user on
        // re-grant. The manager's AX precheck still guards CGEventTapCreate.
        // Also re-arm uiohook if any press/release bindings are registered.
        try {
          reconcileGlobeTap();
        } catch (err) {
          shell.logger.warn('globe-key restart after re-grant threw', {
            message: err instanceof Error ? err.message : String(err),
          });
        }
        try {
          (shell.platform.hotkeys as DarwinHotkeyManager).restartUio?.();
        } catch (err) {
          shell.logger.warn('uiohook restart after re-grant threw', {
            message: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        // Revoke: stop both taps proactively. Native GlobeKey will also
        // self-heal via its tap_lost path when the OS fires the disabled
        // event, but stopping here closes the race where the user revokes
        // while no key is held (no events flowing → disabled callback may
        // not fire promptly).
        try {
          shell.platform.globeKey?.stop();
        } catch (err) {
          shell.logger.warn('globe-key stop on revoke threw', {
            message: err instanceof Error ? err.message : String(err),
          });
        }
        try {
          (shell.platform.hotkeys as DarwinHotkeyManager).stopUio?.();
        } catch (err) {
          shell.logger.warn('uiohook stop on revoke threw', {
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      broadcastAccessibilityLost(granted);
    });
    accessibilityWatcher.start();
  }

  // 2b. Auto-update service. Machine-scoped (no per-user state). Disabled
  // automatically in dev / non-darwin. The recording guard reads orchestrator
  // state through a closure — sign-out leaves `composed` null which the
  // closure treats as "not recording", which is correct.
  updateService = new UpdateService({
    logger: shell.logger,
    analytics: shell.analytics,
    appVersion: shell.appVersion,
    // Block quitAndInstall while audio is being captured AND while the just-
    // stopped session is still transcribing/uploading (the HUD "processing"
    // pill). Restarting mid-capture orphans the in-flight chunk; restarting
    // mid-processing is crash-safe but would skip dictation auto-paste. Both
    // are gated so the install matches the UI's disabled "Update" button.
    isRecording: () => {
      const s = composed?.orchestrator.state;
      if (s === 'recording' || s === 'starting' || s === 'stopping') return true;
      return composedBindings?.transcriptionUx.isBlockingNewRecording() ?? false;
    },
  });
  updateService.onStateChange(() => broadcastUpdateState());
  // Start update checks immediately, independent of auth — an available
  // update is surfaced on the sign-in / onboarding screens too. The scheduler
  // is idempotent and runs an immediate check (no 60s startup delay), then
  // every 4h. Disabled automatically in dev / non-darwin.
  updateService.startScheduler();

  // If a twinmind:// link was clicked before the shell finished initializing
  // (cold-launch via deep link), drain it now so the in-flight signIn picks
  // it up. A no-op if signIn() isn't waiting — the provider just logs it.
  if (pendingAuthCallbackUrl) {
    shell.authProvider.deliverAuthCallback(pendingAuthCallbackUrl);
    pendingAuthCallbackUrl = null;
  }

  // 3. IPC bridge.
  bridge = new IpcBridgeMain(ipcMain, shell.logger);
  wireIpc(bridge);

  // E2E test hook: expose a `globalThis.__e2e` surface so Playwright specs
  // running outside the main process can drive permissions, OAuth callbacks,
  // and read diagnostics via `electronApp.evaluate(cb)`. No-op unless
  // TWINMIND_E2E=1. Lives next to the bridge so it has access to shell +
  // composed + platform fakes.
  registerE2eHooksIfEnabled();

  // 4. Initialize auth + subscribe to state changes.
  await shell.authProvider.initialize();
  shell.authProvider.onAuthChange(async () => {
    const userId = shell!.authProvider.getState().userId;
    try {
      await swapComposedTo(userId);
    } catch (err) {
      shell!.logger.error('swapComposedTo failed', {
        message: err instanceof Error ? err.message : String(err),
      });
    }
    // Update checks run regardless of auth (scheduler started once at boot),
    // so there's nothing to start/stop here on a sign-in/sign-out transition.
    if (userId !== null) {
      // Tag every subsequent analytics event with this user_id. Pre-sign-in
      // events still flow with device_id only; the first post-identify event
      // lets Amplitude stitch anonymous activity into the user's profile.
      shell!.analytics.identify(userId);
    }
    // Note: we do NOT clear the cached user_id on sign-out (no clear API
    // on IAnalyticsClient). Events between sign-out and re-sign-in keep the
    // previous user_id; misattribution risk is small for most users.
    broadcastAuthState();
  });

  // 5. Seed onboardingComplete from globalDb.
  onboardingComplete = shell.globalDb.getOnboardingCompletedAt() !== null;

  // 6. If already authenticated (rehydrated from globalDb), compose now.
  const initialUserId = shell.authProvider.getState().userId;
  if (initialUserId !== null) {
    // Identify BEFORE swapComposedTo so any analytics events emitted by the
    // per-user composition (recovery, queue startup) already carry user_id.
    // onAuthChange doesn't fire on rehydrate, so this is the only place
    // identify gets called for a session resumed from disk.
    shell.analytics.identify(initialUserId);
    try {
      await swapComposedTo(initialUserId);
    } catch (err) {
      shell.logger.error('initial composeForUser failed', {
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 7. Create the HUD + main window + tray. HUD honors `onboardingComplete`
  // (suppressed during onboarding) AND the persisted "hide floating button"
  // preference (machine-scoped) — orthogonal gates, so a hidden button stays
  // hidden across restarts with no flash.
  hud = new FloatingHudWindow(
    PRELOAD_PATH,
    HUD_HTML,
    process.env.NODE_ENV === 'development' ? HUD_DEV_URL : undefined,
    onboardingComplete,
    shell.globalDb.getFloatingButtonHidden(),
  );
  // Wire the edge-anchor pusher so the HUD can tell the renderer to flip
  // the hover-group expansion direction when the pill hugs a screen edge.
  // Push only to the HUD's own webContents — main window doesn't care.
  hud.setEdgeAnchorPusher((anchor) => {
    if (!bridge || !hud) return;
    try {
      bridge.broadcast(hud.webContents(), PUSH.HUD_EDGE_ANCHOR, anchor);
    } catch {
      /* HUD already torn down */
    }
  });
  // Seed the HUD with the current Accessibility-grant state once it can
  // subscribe. The watcher only emits on transitions, so without this push
  // a cold-launch with Accessibility already denied would leave the HUD
  // banner hidden until the user toggled the permission. Mirrors the
  // broadcastAuthState / broadcastUpdateState pattern below.
  hud.webContents().once('did-finish-load', () => {
    broadcastAccessibilityLost(accessibilityWatcher?.current() ?? true);
  });
  // In-app meeting-detection notification toast (top-right). Constructed
  // unconditionally and kept hidden; revealed only when a meeting is detected.
  // Separate window from the HUD on purpose (see NotificationWindow docstring).
  notifyWindow = new NotificationWindow(
    PRELOAD_PATH,
    NOTIFY_HTML,
    process.env.NODE_ENV === 'development' ? NOTIFY_DEV_URL : undefined,
  );
  // NotificationCenter owns the card stack. bridge was created above (2116).
  notificationCenter = new NotificationCenter({
    window: notifyWindow,
    bridge: bridge!,
    logger: shell.logger,
  });
  // Re-push the snapshot once the notify renderer has loaded (and on reloads),
  // so a card that was added before the window finished loading still shows.
  notifyWindow.webContents().on('did-finish-load', () => {
    notificationCenter?.rebroadcast();
  });
  mainWindow = createMainWindow();
  tray = new TrayManager({
    onOpenHome: () => openHome(),
    isFloatingButtonHidden: () => requireShell().globalDb.getFloatingButtonHidden(),
    onToggleFloatingButton: () =>
      applyFloatingButtonHidden(!requireShell().globalDb.getFloatingButtonHidden()),
    logger: shell.logger,
  });
  tray.init();

  // 8. Broadcast initial auth + update state once the renderer can subscribe.
  if (mainWindow) {
    mainWindow.webContents.once('did-finish-load', () => {
      broadcastAuthState();
      broadcastUpdateState();
    });
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', async (event) => {
  if (!shell) return;
  event.preventDefault();
  // Fire app_quit BEFORE teardown so it's already in the queue when
  // shell.shutdown() awaits the flush below. reason='user' for v1 — we
  // don't yet distinguish updater-triggered quits from user-initiated.
  shell.analytics.track('app_quit', { reason: 'user' });
  tray?.destroy();
  hud?.destroy();
  notifyWindow?.destroy();
  accessibilityWatcher?.stop();
  accessibilityWatcher = null;
  if (composedBindings) {
    detachComposedBindings(composedBindings);
    composedBindings = null;
  }
  if (composed) {
    try {
      await composed.shutdown();
    } catch {
      /* best-effort */
    }
    composed = null;
  }
  // Tear down the update service BEFORE shell.shutdown() so its timers stop
  // firing during teardown. When this quit was triggered by quitAndInstall,
  // the squirrel installer is waiting for our process to exit — anything
  // that delays `app.exit(0)` below also delays the in-place swap.
  if (updateService) {
    try {
      await updateService.shutdown();
    } catch {
      /* best-effort */
    }
    updateService = null;
  }
  // Nothing to restore on quit: AppleFnUsageType is no longer touched. The Fn
  // emoji panel is suppressed in the Globe CGEventTap, so the OS preference
  // keeps whatever value the user chose.
  await shell.shutdown();
  shell = null;
  audioProcessHandle?.kill();
  app.exit(0);
});

app.on('activate', () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
    return;
  }
  if (!mainWindow.isVisible()) {
    showMainWindowOnCurrentSpace(mainWindow);
  }
});

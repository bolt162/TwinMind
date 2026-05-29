/**
 * NotificationWindow — in-app notification toast, pinned to the top-right of
 * the active display.
 *
 * This is a SEPARATE surface from the floating HUD. The HUD owns recording
 * affordances (dictate/meeting pill, recording/processing/failed/permission
 * banners); this window owns transient, OS-notification-style alerts. Today it
 * carries exactly one alert type — the meeting-detection prompt ("Recording
 * detected — Start a meeting note?") that used to be a macOS system
 * notification. Keeping it as its own window means in-app notifications never
 * depend on the macOS notification permission (which proved fragile) and can
 * grow to stack multiple alerts later without entangling the HUD.
 *
 * Behavior mirrors FloatingHudWindow's window setup: frameless, transparent,
 * non-activating macOS `panel` so clicking the card never steals focus from
 * the user's active app, visible on every Space including fullscreen apps
 * (essential — meeting detection fires while the user is in a fullscreen
 * Zoom/Meet). Hidden by default; revealed on demand and re-placed on the
 * cursor's display each time so it follows multi-monitor setups.
 *
 * The window is NOT click-through: it's only visible while a prompt is up and
 * is sized to the card, so its small top-right footprint capturing clicks
 * matches how a real notification behaves.
 */

import { BrowserWindow, screen, type WebContents } from 'electron';

// Sized for the toast card (380 × 104) plus the 8 px transparent inset the
// renderer pads with (`p-2`). Tall/wide enough for icon + two text lines +
// Dismiss/Start buttons in one row.
const CARD_WIDTH = 380;
const CARD_HEIGHT = 104;
// Gap from the workArea's top-right corner — below the menu bar, clear of the
// screen edge. Matches the inset macOS uses for its own notifications.
const MARGIN = 16;

// Relative offset above 'screen-saver' (NSScreenSaverWindowLevel = 1000). Apps
// like Zoom park always-on-top banners at exactly 1000; +1 is enough to win
// deterministically, but a small margin guards against an app that itself used
// a tiny offset. Still ~2 billion below the OS's reserved system levels, so
// real macOS notifications/alerts remain above us.
const ALWAYS_ON_TOP_OFFSET = 2;

export class NotificationWindow {
  private readonly win: BrowserWindow;

  constructor(preloadPath: string, htmlPath: string, devUrl?: string) {
    this.win = new BrowserWindow({
      width: CARD_WIDTH,
      height: CARD_HEIGHT,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      // macOS panel: non-activating window that doesn't steal focus on click —
      // the user can hit Start/Dismiss without their current app losing focus.
      ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      show: false,
      focusable: false,
      acceptFirstMouse: true,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });

    // Visible on every Space + over fullscreen apps — the meeting-detection
    // prompt fires precisely when the user is inside a fullscreen Zoom/Meet.
    // `skipTransformProcessType` keeps Electron from demoting the app to
    // UIElement as a side effect (same rationale as FloatingHudWindow).
    this.win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    // Sit above other apps' top-right overlays — notably Zoom's "take note"
    // banner. Zoom's banner is its own window at NSScreenSaverWindowLevel
    // (1000), so plain 'screen-saver' only *ties* it and loses the order (Zoom
    // raises its banner front afterward). A strictly-higher level wins
    // deterministically regardless of ordering: 'screen-saver' + a relative
    // offset. The offset stays well below the OS's own reserved top levels, so
    // genuine system alerts/notifications still appear above us.
    this.win.setAlwaysOnTop(true, 'screen-saver', ALWAYS_ON_TOP_OFFSET);

    if (devUrl) {
      void this.win.loadURL(devUrl);
    } else {
      void this.win.loadFile(htmlPath);
    }
  }

  /** Renderer webContents for IpcBridgeMain.broadcast. */
  webContents(): WebContents {
    return this.win.webContents;
  }

  /**
   * Reveal the toast for a detected meeting. Main pushes MEETING_DETECTED to
   * the renderer separately (so the card knows the promptId); this just places
   * the window top-right on the cursor's display and shows it.
   */
  show(): void {
    if (this.win.isDestroyed()) return;
    this.placeTopRight();
    // Re-assert the level on every reveal — cheap insurance in case anything
    // reset it, and it re-orders us front at the high level when the toast
    // appears (e.g. after Zoom's banner already claimed the corner).
    this.win.setAlwaysOnTop(true, 'screen-saver', ALWAYS_ON_TOP_OFFSET);
    if (!this.win.isVisible()) this.win.show();
  }

  /** Hide the toast — called when the user accepts / dismisses / it times out. */
  hide(): void {
    if (this.win.isDestroyed()) return;
    if (this.win.isVisible()) this.win.hide();
  }

  /** Used by main.ts on app quit. */
  destroy(): void {
    if (!this.win.isDestroyed()) this.win.destroy();
  }

  /** Pin to the top-right of whichever display has the cursor right now. */
  private placeTopRight(): void {
    const cursor = screen.getCursorScreenPoint();
    const { x, y, width } = screen.getDisplayNearestPoint(cursor).workArea;
    this.win.setBounds({
      x: x + width - CARD_WIDTH - MARGIN,
      y: y + MARGIN,
      width: CARD_WIDTH,
      height: CARD_HEIGHT,
    });
  }
}

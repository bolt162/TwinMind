/**
 * FloatingHudWindow — the always-on-top mic-button overlay (Wispr Flow style).
 *
 * Architecture: §4 (renderer is a thin view), §16.2 (settings — "show in menu
 * bar" toggle interacts with this).
 *
 * Behavior:
 *  - Small, frameless, transparent, sandboxed window with a single React
 *    component (HUD entry in `src/renderer/hud/`).
 *  - **Visible on every macOS Space**, including fullscreen apps
 *    (`setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`).
 *  - **Follows the cursor's display on multi-monitor setups**: placed on the
 *    display currently under the cursor at construction time, and re-placed
 *    when the display configuration changes or when `revealOnActiveDisplay()`
 *    is called from main (e.g., on hotkey trigger).
 *  - macOS `type: 'panel'` makes the window non-activating — clicking it
 *    triggers the React handler without stealing focus from the user's
 *    active app, which matters for dictation-into-other-apps.
 */

import path from 'node:path';
import { BrowserWindow, screen, type WebContents } from 'electron';
import type { HudEdgeAnchor, HudPillVisual } from '@ipc/channels';

// Window is sized for the *failed* pill width plus the right-side Home
// button (~32px + gap) — wider and taller than the recording/idle states —
// so CSS transitions inside the renderer can grow the pill into the error
// banner without resizing the BrowserWindow.
const HUD_WIDTH = 480;
const HUD_HEIGHT = 124;
const DISPLAY_MARGIN = 24;

// ─── Pill geometry inside the 480 × 124 transparent window ──────────────────
// The idle pill is CENTERED in the window. The renderer makes the main pill
// the only in-flow child of a `justify-center` wrapper; Home + Dictate are
// absolutely positioned flanks that don't shift it. So the pill's left edge
// sits at (480 - 56) / 2 = 212. Drag clamping keeps THIS 56 × 32 rectangle
// inside the cursor-nearest display's workArea — the surrounding transparent
// surround (incl. the absolute flanks) is allowed to extend past the workArea
// edges. MUST match `pillWidth('idle') / PILL_HEIGHT_IDLE` in the renderer
// (HudApp.tsx) or the drag clamp drifts.
const PILL_IDLE_WIDTH = 56;
const PILL_IDLE_HEIGHT = 32;
// Centered idle pill: left edge = (window − pill) / 2. Because the pill is
// genuinely window-centered (not the middle of an asymmetric group), this also
// makes every banner — which morphs from this same pill — centered, matching
// the centered-bounds assumption in `computeWindowPosForState` so wide banners
// no longer clip at the window/screen edge.
const PILL_OFFSET_X = Math.round((HUD_WIDTH - PILL_IDLE_WIDTH) / 2);
// Dynamic visible bounds in hover-idle: Home(28) + 8 gap + main pill
// (expanded ~140) + 8 gap + Capture notes pill(~120) ≈ 304. Used only by the
// workArea clamping check below — if the user has the HUD dragged near
// a screen edge, this is the bounds we don't want to overflow.
const HOVER_GROUP_VISIBLE_WIDTH = 304;
const PILL_OFFSET_Y = (HUD_HEIGHT - PILL_IDLE_HEIGHT) / 2; // 46

// Threshold (px) for declaring the pill "near" an edge — used to flip the
// hover-group expansion direction in the renderer. 12 px gives a small
// buffer so micro-jitter doesn't keep toggling the anchor.
const EDGE_ANCHOR_THRESHOLD_PX = 12;

/**
 * Visual-state → expected-visible-bounds in the HUD window. Used for the
 * banner / large-state repositioning logic: when the renderer enters one
 * of these states, main checks whether the bounds would extend past the
 * display's workArea at the user's drag anchor. If so, main shifts the
 * window the minimum distance needed to fit, then restores the window to
 * the anchor when the state returns to one that fits.
 *
 * Bounds are CONSERVATIVE — they assume the visible content centers
 * horizontally + vertically inside the window. The hover/recording states
 * are small enough that they always fit at any drag anchor; only the
 * banner states (failed, disconnected) can actually trigger a shift.
 */
const VISUAL_BOUNDS: Record<HudPillVisual, { width: number; height: number }> = {
  idle: { width: PILL_IDLE_WIDTH, height: PILL_IDLE_HEIGHT },
  hoverIdle: { width: HOVER_GROUP_VISIBLE_WIDTH, height: 28 },
  busy: { width: 80, height: 32 },
  recording: { width: 112, height: 32 }, // keep in sync with pillWidth('recording')
  processing: { width: 60, height: 32 },
  failed: { width: 400, height: 100 },
  dictationLimit: { width: 400, height: 100 },
  meetingLimit: { width: 400, height: 100 },
  disconnected: { width: 400, height: 100 },
  micPermission: { width: 400, height: 100 },
  accessibilityRequired: { width: 400, height: 100 },
  resumeRecording: { width: 400, height: 100 },
  // Toast pill: idle-height, wider to fit "Copied to clipboard ✓".
  // Animates back to idle bounds after the 2 s fade.
  copiedToast: { width: 180, height: 32 },
};

export class FloatingHudWindow {
  private readonly win: BrowserWindow;
  /**
   * User's preferred window position — set on drag-end. State-change
   * repositioning compares against this; when the visual state collapses
   * back to one that fits at the anchor, we restore to it.
   */
  private anchorPos: { x: number; y: number } | null = null;
  /**
   * Last visual state the renderer reported. Used by the orchestration to
   * decide window position whenever something changes (state, drag, display).
   */
  private currentVisual: HudPillVisual = 'idle';
  /**
   * Optional emitter for edge-anchor pushes to the renderer (so it can flip
   * the hover-group expansion direction). Wired by main after the bridge is
   * available; no-op until then.
   */
  private edgeAnchorPusher: ((anchor: HudEdgeAnchor) => void) | null = null;
  /** Cache so we don't fire EDGE_ANCHOR pushes when nothing changed. */
  private lastEdgeAnchor: HudEdgeAnchor | null = null;
  /**
   * The user's "hide the floating button" preference (tray / Settings toggle,
   * persisted machine-scoped in GlobalDb). When true we suppress the HUD — but
   * ONLY while it's in an idle visual state. Any active state (recording /
   * processing / banners) force-shows it via `applyVisibility`, and it re-hides
   * when the state returns to idle. Seeded from the constructor so a restart
   * honors the last preference with no flash.
   */
  private userHidden = false;
  /**
   * Onboarding gate, distinct from `userHidden`. The HUD is "released" (allowed
   * to be visible at all) once onboarding is complete — either it already was
   * at construction (`initiallyVisible`), or main calls `revealOnActiveDisplay`
   * when the wizard finishes. Until released, `applyVisibility` is a no-op so
   * the renderer reporting its visual state during onboarding can't surface the
   * HUD. After release this stays true for the process lifetime.
   */
  private released = false;

  /** Construct, position on the cursor's display, and load the HUD HTML.
   *  `initiallyVisible=false` keeps the window hidden after load — main reveals
   *  it later (used to suppress the HUD during onboarding). `userHidden=true`
   *  is the orthogonal persisted "hide the floating button" preference; when
   *  set, the idle pill stays hidden even after onboarding, but active states
   *  (recording / banners) still force-show via `applyVisibility`. */
  constructor(
    preloadPath: string,
    htmlPath: string,
    devUrl?: string,
    initiallyVisible = true,
    userHidden = false,
  ) {
    this.userHidden = userHidden;
    this.released = initiallyVisible;
    this.win = new BrowserWindow({
      width: HUD_WIDTH,
      height: HUD_HEIGHT,
      // Hide chrome — we render our own pill button in React.
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      // macOS panel: non-activating window that doesn't steal focus on click.
      // Falls back gracefully on other platforms.
      ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      // Don't show until the renderer has laid out, to avoid a flash.
      show: false,
      // Don't move the OS focus when the user clicks the button.
      focusable: false,
      // Allow click-through behavior to be set by the renderer later if needed.
      acceptFirstMouse: true,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });

    // Show across all macOS Spaces — including fullscreen apps the user
    // is dictating into. `visibleOnFullScreen: true` is needed so the HUD
    // doesn't disappear when any other app goes fullscreen.
    // `skipTransformProcessType: true` (V1 carries this) stops Electron
    // from auto-toggling the app's UIElement / Foreground process type as
    // a side effect — without it, setting `visibleOnAllWorkspaces(true)`
    // can silently demote the app to UIElement on some macOS versions and
    // confuse the Dock-visibility logic in createMainWindow.
    this.win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });

    // `pop-up-menu` (NSPopUpMenuWindowLevel = 101) sits above the macOS
    // Dock (NSDockWindowLevel = 20) so the HUD pill stays visible and
    // clickable when:
    //   - the user drags the pill into the dock's visible footprint, or
    //   - dock auto-hide is on and the dock auto-reveals over our pill.
    // Previously this was `floating` (level 3) — the dock drew on top
    // of us and stole the clicks. Wispr Flow's HUD uses an equivalent
    // level for the same reason.
    //
    // What we DON'T cover at this level: security prompts and the
    // screensaver (both at level 1000+). What we DO cover that we
    // didn't before: other apps' right-click pop-up menus, and macOS
    // system notifications (level 25). In practice these don't visually
    // collide with the pill's bottom-center footprint, but it's a real
    // deviation from `floating` worth knowing.
    this.win.setAlwaysOnTop(true, 'pop-up-menu');

    // Default to "click-through everywhere except where the renderer says
    // otherwise". The HUD window is sized for the widest pill state (failed
    // banner ~340px) but the visible content is much smaller most of the
    // time — the 250-380px of transparent surround used to capture clicks,
    // blocking apps behind the HUD and triggering macOS panel-activation
    // (which raised the main window). With forward:true, mouseenter on the
    // pill/Home-button still fires and the renderer toggles ignore back
    // off so clicks land where the user actually intends.
    this.win.setIgnoreMouseEvents(true, { forward: true });

    // Load the HUD HTML. Dev mode points at the vite dev server with a hash
    // route so the same vite process can serve main + hud.
    if (devUrl) {
      void this.win.loadURL(devUrl);
    } else {
      void this.win.loadFile(htmlPath);
    }

    this.placeOnActiveDisplay();
    // Show on first paint only when onboarding allows it AND the user hasn't
    // hidden the floating button. An active visual state can still force it
    // visible later via `applyVisibility` (the renderer reports state once it
    // mounts), so a hidden HUD that cold-launches into a recovered recording
    // will surface correctly.
    if (initiallyVisible && !this.userHidden) {
      this.win.once('ready-to-show', () => this.win.show());
    }

    // Reposition (only if currently off-screen) on display configuration
    // changes — handles monitor disconnect, resolution change, dock-resize.
    screen.on('display-metrics-changed', () => this.ensureOnScreen());
    screen.on('display-added', () => this.ensureOnScreen());
    screen.on('display-removed', () => this.ensureOnScreen());
  }

  /** Renderer webContents for IpcBridgeMain.broadcast. */
  webContents(): WebContents {
    return this.win.webContents;
  }

  /**
   * Show the HUD, raising it on the active display only when it's lost —
   * hidden, off-screen, or on a now-disconnected display. If the user has
   * manually dragged the HUD to a spot they like, we keep it there on
   * every subsequent reveal.
   */
  revealOnActiveDisplay(): void {
    if (this.win.isDestroyed()) return;
    // A reveal request means onboarding is over (or never gated this launch):
    // release the HUD so visibility is henceforth governed by user-hide + state.
    this.released = true;
    // Re-place if lost (hidden / off-screen / on a now-disconnected display)
    // BEFORE deciding to show, so applyVisibility shows it in the right spot.
    if (!this.win.isVisible() || !this.isOnAnyDisplay()) {
      this.placeOnActiveDisplay();
    }
    // Actual show/hide is governed centrally: a reveal request can't override
    // the user's hide preference while the HUD is idle. If an active state is
    // current (or the user hasn't hidden it), this shows; otherwise no-op.
    this.applyVisibility();
  }

  /** True iff the HUD's current bounds intersect at least one display. */
  private isOnAnyDisplay(): boolean {
    const bounds = this.win.getBounds();
    return screen.getAllDisplays().some((d) => intersects(d.workArea, bounds));
  }

  /**
   * Set the persisted "hide the floating button" preference. Hiding only
   * suppresses the idle pill — an active state keeps the HUD visible until it
   * returns to idle (see `applyVisibility`). Idempotent.
   */
  setUserHidden(hidden: boolean): void {
    if (this.userHidden === hidden) return;
    this.userHidden = hidden;
    this.applyVisibility();
  }

  /** Current value of the hide preference (source of truth lives in GlobalDb). */
  isUserHidden(): boolean {
    return this.userHidden;
  }

  /**
   * Central show/hide decision. The HUD is visible when EITHER the user hasn't
   * hidden it, OR the current visual state is "active" (anything that isn't the
   * idle pill — recording, processing, and all banners). This is the single
   * chokepoint every visibility path funnels through, so a hidden button still
   * surfaces for recordings/alerts and auto-hides the moment it returns to idle.
   */
  private applyVisibility(): void {
    if (this.win.isDestroyed()) return;
    // Until released (onboarding complete), the HUD stays as main left it —
    // hidden. The renderer reporting a visual state must not surface it.
    if (!this.released) return;
    const shouldShow = !this.userHidden || isActiveVisual(this.currentVisual);
    const isVisible = this.win.isVisible();
    if (shouldShow && !isVisible) {
      if (!this.isOnAnyDisplay()) this.placeOnActiveDisplay();
      this.win.show();
    } else if (!shouldShow && isVisible) {
      this.win.hide();
    }
  }

  hide(): void {
    this.win.hide();
  }

  // ─── Manual drag (called by the HUD renderer) ──────────────────────────
  // We could enable native drag with `-webkit-app-region: drag` on the
  // pill, but that intercepts all click events — drag and click on the
  // same element is incompatible. Instead the renderer tracks mousedown
  // → mousemove → mouseup in JS and asks main to move the window. We
  // snapshot the bounds at beginDrag so the renderer can pass simple
  // deltas instead of having to know absolute coordinates.
  private dragSnapshot: { x: number; y: number } | null = null;

  beginDrag(): void {
    const b = this.win.getBounds();
    this.dragSnapshot = { x: b.x, y: b.y };
  }

  dragMoveBy(dx: number, dy: number): void {
    if (!this.dragSnapshot) return;
    const targetX = Math.round(this.dragSnapshot.x + dx);
    const targetY = Math.round(this.dragSnapshot.y + dy);
    const { x: clampedX, y: clampedY } = clampPillToWorkArea(targetX, targetY);
    this.win.setPosition(clampedX, clampedY);
    // Push the new edge-anchor based on where the pill actually landed.
    // Renderer uses this to flip hover-group expansion direction so the
    // Take-notes / Home buttons don't render past the screen edge.
    this.maybePushEdgeAnchor(clampedX, clampedY);
  }

  endDrag(): void {
    this.dragSnapshot = null;
    // Persist the post-drag position as the user's anchor — state-change
    // repositioning will return here when the visual collapses to something
    // that fits.
    const b = this.win.getBounds();
    this.anchorPos = { x: b.x, y: b.y };
  }

  /**
   * Wired by main after the IPC bridge exists so we can push edge-anchor
   * updates to the renderer. Calling without a pusher set is a no-op.
   */
  setEdgeAnchorPusher(pusher: (anchor: HudEdgeAnchor) => void): void {
    this.edgeAnchorPusher = pusher;
    // Push the current anchor on first wire-up so the renderer starts
    // with a correct value.
    const b = this.win.getBounds();
    this.maybePushEdgeAnchor(b.x, b.y);
  }

  /**
   * Renderer notifies us whenever its pill visual changes. We may need to
   * shift the window so the larger states (banner: 400 × 100) fit inside
   * the workArea even if the user dragged the idle pill near an edge.
   * When the state returns to one that fits at the anchor, we restore.
   */
  setVisualState(visual: HudPillVisual): void {
    if (this.win.isDestroyed()) return;
    this.currentVisual = visual;
    // Lazy-init anchor: if the user hasn't dragged yet, the current window
    // position IS the anchor (= initial placeOnActiveDisplay).
    if (this.anchorPos === null) {
      const b = this.win.getBounds();
      this.anchorPos = { x: b.x, y: b.y };
    }
    const target = computeWindowPosForState(visual, this.anchorPos);
    const current = this.win.getBounds();
    if (current.x !== target.x || current.y !== target.y) {
      this.win.setPosition(target.x, target.y);
      this.maybePushEdgeAnchor(target.x, target.y);
    }
    // Reconcile visibility with the new state: when the user has hidden the
    // button, an active state (recording / processing / banner) force-shows
    // the HUD and a return to idle re-hides it. No-op when not hidden.
    this.applyVisibility();
  }

  /** Compute + diff + push edge anchor; cheap no-op when unchanged. */
  private maybePushEdgeAnchor(winX: number, winY: number): void {
    if (!this.edgeAnchorPusher) return;
    const cursor = screen.getCursorScreenPoint();
    const wa = screen.getDisplayNearestPoint(cursor).workArea;
    const pillLeft = winX + PILL_OFFSET_X;
    const pillRight = pillLeft + PILL_IDLE_WIDTH;
    const pillTop = winY + PILL_OFFSET_Y;
    const pillBottom = pillTop + PILL_IDLE_HEIGHT;
    const x: HudEdgeAnchor['x'] =
      pillLeft - wa.x <= EDGE_ANCHOR_THRESHOLD_PX
        ? 'left'
        : wa.x + wa.width - pillRight <= EDGE_ANCHOR_THRESHOLD_PX
          ? 'right'
          : 'center';
    const y: HudEdgeAnchor['y'] =
      pillTop - wa.y <= EDGE_ANCHOR_THRESHOLD_PX
        ? 'top'
        : wa.y + wa.height - pillBottom <= EDGE_ANCHOR_THRESHOLD_PX
          ? 'bottom'
          : 'center';
    const next: HudEdgeAnchor = { x, y };
    const prev = this.lastEdgeAnchor;
    if (prev && prev.x === next.x && prev.y === next.y) return;
    this.lastEdgeAnchor = next;
    this.edgeAnchorPusher(next);
  }

  /**
   * Renderer-driven click-through toggle. The HUD window starts with
   * ignore=true (all clicks pass through); the renderer flips it to false
   * on mouseenter of the pill/Home button and back to true on mouseleave.
   * `forward:true` keeps mousemove events flowing so the renderer can
   * actually detect those enter/leave transitions even while ignoring.
   */
  setMouseIgnore(ignore: boolean): void {
    if (this.win.isDestroyed()) return;
    this.win.setIgnoreMouseEvents(ignore, { forward: ignore });
  }

  /** Used by main.ts on app quit. */
  destroy(): void {
    if (!this.win.isDestroyed()) this.win.destroy();
  }

  /** Move to the bottom-center of whichever display has the cursor right now. */
  private placeOnActiveDisplay(): void {
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    const { x, y, width, height } = display.workArea;
    this.win.setBounds({
      x: x + Math.round((width - HUD_WIDTH) / 2),
      y: y + height - HUD_HEIGHT - DISPLAY_MARGIN,
      width: HUD_WIDTH,
      height: HUD_HEIGHT,
    });
  }

  /**
   * If the HUD's current position is no longer on any connected display
   * (monitor disconnected), recenter on the active display. Otherwise leave
   * it where the user (or last reveal) put it.
   */
  private ensureOnScreen(): void {
    const bounds = this.win.getBounds();
    const displays = screen.getAllDisplays();
    const stillOnScreen = displays.some((d) => intersects(d.workArea, bounds));
    if (!stillOnScreen) this.placeOnActiveDisplay();
  }
}

/**
 * Idle-like visual states: the small dot, its hover expansion, and the
 * transient "Copied ✓" toast. These are the only states a hidden floating
 * button stays suppressed in — everything else (recording, processing, and
 * every banner) is "active" and force-shows the HUD. Centralized here so the
 * hide rule has one definition.
 */
const IDLE_LIKE_VISUALS: ReadonlySet<HudPillVisual> = new Set<HudPillVisual>([
  'idle',
  'hoverIdle',
  'copiedToast',
]);

/** True iff `visual` should force a hidden HUD back into view. */
function isActiveVisual(visual: HudPillVisual): boolean {
  return !IDLE_LIKE_VISUALS.has(visual);
}

/** True iff `a` and `b` share at least one pixel. */
function intersects(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

/**
 * Clamp a candidate window (x, y) so the idle pill bounds stay inside the
 * cursor-nearest display's workArea. The transparent surround is allowed
 * to extend past workArea on every side — only the visible 44 × 22 pill
 * is constrained. Using `workArea` (not `display.bounds`) means the top
 * edge respects the macOS menu bar and the bottom edge respects the dock.
 */
function clampPillToWorkArea(targetX: number, targetY: number): { x: number; y: number } {
  const cursor = screen.getCursorScreenPoint();
  const wa = screen.getDisplayNearestPoint(cursor).workArea;
  // Pill spans (winX + PILL_OFFSET_X, winY + PILL_OFFSET_Y) to
  // (winX + PILL_OFFSET_X + PILL_IDLE_WIDTH, winY + PILL_OFFSET_Y + PILL_IDLE_HEIGHT).
  // Solve for winX such that PILL stays in [wa.x, wa.x + wa.width].
  const minX = wa.x - PILL_OFFSET_X;
  const maxX = wa.x + wa.width - PILL_OFFSET_X - PILL_IDLE_WIDTH;
  const minY = wa.y - PILL_OFFSET_Y;
  const maxY = wa.y + wa.height - PILL_OFFSET_Y - PILL_IDLE_HEIGHT;
  return {
    x: Math.max(minX, Math.min(targetX, maxX)),
    y: Math.max(minY, Math.min(targetY, maxY)),
  };
}

/**
 * Compute the window position required so the visible bounds for `visual`
 * fit inside the cursor-nearest display's workArea. Starts from the user's
 * anchor (drag-end position) and shifts MINIMALLY to fit.
 *
 * For small states (idle, hover, recording, processing) the anchor always
 * fits — we return it unchanged. For banner states (failed, disconnected)
 * the visible content is 400 × 100, much wider than any per-edge slack
 * the pill-bounds clamp leaves, so the window has to shift inward. When
 * the state returns to a small one, the caller restores to the anchor.
 *
 * Visible content for a state is assumed centered horizontally + vertically
 * in the HUD window. The renderer guarantees this: the main pill (and every
 * banner it morphs into) is the only in-flow child of the `items-center
 * justify-center` wrapper, with Home/Dictate as absolute flanks that don't
 * shift it. So this centered-bounds math matches what's actually drawn, which
 * is what keeps wide banners from clipping at the workArea edge.
 */
function computeWindowPosForState(
  visual: HudPillVisual,
  anchor: { x: number; y: number },
): { x: number; y: number } {
  const bounds = VISUAL_BOUNDS[visual];
  // Visible content centered in the window:
  const offsetX = Math.round((HUD_WIDTH - bounds.width) / 2);
  const offsetY = Math.round((HUD_HEIGHT - bounds.height) / 2);
  // Use the display the ANCHOR is on, not the cursor — the cursor might be
  // anywhere when a state changes asynchronously (e.g., backend reports
  // failure while user's mouse is in another window).
  const wa = screen.getDisplayNearestPoint({ x: anchor.x, y: anchor.y }).workArea;
  const minX = wa.x - offsetX;
  const maxX = wa.x + wa.width - offsetX - bounds.width;
  const minY = wa.y - offsetY;
  const maxY = wa.y + wa.height - offsetY - bounds.height;
  return {
    x: Math.max(minX, Math.min(anchor.x, maxX)),
    y: Math.max(minY, Math.min(anchor.y, maxY)),
  };
}

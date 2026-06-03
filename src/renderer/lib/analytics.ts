/**
 * Renderer analytics helper.
 *
 * Thin, safe wrapper over `window.electronAPI.analytics.track`. UI code calls
 * `track('home_viewed')` (or with primitive-only props); this forwards the
 * event to the main-side Amplitude client over IPC and — critically — never
 * throws or rejects into the UI. Analytics is best-effort: a missing bridge,
 * a not-yet-ready shell, or a validation rejection must not break a click
 * handler or an effect.
 */

import type { AnalyticsEvent, AnalyticsPropertyValue } from '@ipc/analytics';

export function track(
  event: AnalyticsEvent,
  properties?: Record<string, AnalyticsPropertyValue>,
): void {
  try {
    void window.electronAPI.analytics.track({ event, properties }).catch(() => {});
  } catch {
    // window.electronAPI absent (e.g. tests / non-Electron preview) — ignore.
  }
}

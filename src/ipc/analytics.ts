/**
 * Analytics event vocabulary — the single source of truth shared by main and
 * renderer.
 *
 * Architecture: §13.3 — typed event names, no PII. This file is deliberately
 * dependency-free (no Node, no Amplitude SDK) so it is safe to import from the
 * renderer bundle. The main-side `AnalyticsClient` re-exports `AnalyticsEvent`
 * from here, and `validators.ts` builds its Zod enum from `ANALYTICS_EVENTS`,
 * so the allow-list never drifts between the two ends.
 *
 * Add event names cautiously — every entry is a public part of the analytics
 * contract. Renderer-originated events (UI interactions) are forwarded through
 * the `analytics.track` IPC channel to the one main-side Amplitude client; the
 * renderer never talks to Amplitude directly.
 */

export const ANALYTICS_EVENTS = [
  // ─── App lifecycle / core flows (emitted from main) ──────────────────────
  'app_launched',
  'app_quit',
  'onboarding_step_completed',
  'permission_requested',
  'recording_started',
  'recording_stopped',
  'transcription_succeeded',
  'transcription_failed',
  'chunk_vad_skipped',
  'device_change_during_recording',
  'crash_recovery_performed',
  'offline_queue_drained',
  'mic_activity_detected',
  'meeting_notification_shown',
  'meeting_notification_failed',
  'meeting_notification_outcome',
  'meeting_detection_suppressed',
  'calendar_notification_shown',
  'calendar_notification_outcome',
  'settings_changed',
  'diagnostic_bundle_exported',
  'data_deleted',
  'installer_completed',
  'update_check_started',
  'update_available',
  'update_downloaded',
  'update_install_clicked',
  'update_install_blocked_by_recording',
  'update_error',
  /**
   * Umbrella event for failures that don't have (or don't warrant) their own
   * typed event. Properties carry a `type` string for filtering — e.g.
   * `auth_sign_in`, `summary_request`, `native_addon_load`. Tailored errors
   * (transcription_failed, update_error) keep their specific events because
   * their property shapes are richer.
   */
  'error_occurred',

  // ─── Renderer UI events (forwarded via the analytics.track IPC) ──────────
  // Sign-in gate (SignInScreen). Added with the Figma light-UI migration.
  'sign_in_viewed',
  'sign_in_clicked',
  'sign_in_cancel_clicked',
  // Onboarding wizard (OnboardingFlow). `step` carries the wizard step name
  // (welcome | mic | audioCapture | accessibility | hotkey); `kind` carries the
  // permission (mic | audioCapture | accessibility). Mirrors the main-side
  // `onboarding_step_completed` / `permission_requested` from the UI side.
  'onboarding_step_viewed',
  'onboarding_get_started_clicked',
  'onboarding_permission_enable_clicked',
  'onboarding_permission_granted',
  'onboarding_next_clicked',
  'onboarding_hotkey_changed',
  'onboarding_all_set_shown',
  'onboarding_completed',
  // Home / main-window shell. Added with the Figma light-UI migration.
  'home_viewed',
  'view_all_memories_clicked',
  'tab_changed',
  'try_it_field_focused',
  'ask_anything_clicked',
  // Dictations tab.
  'dictations_viewed',
  'dictation_copied',
  'dictation_deleted',
  'dictation_retried',
  // Notes (meetings) tab.
  'notes_viewed',
  'notes_open_on_web_clicked',
  'note_opened',
  'note_copied',
  'note_summary_viewed',
  'note_summary_generated',
  'note_deleted',
  'note_retried',
  'note_detail_viewed',
  'note_renamed',
  // Settings tab.
  'settings_viewed',
  'sign_out_clicked',
  'delete_all_data_clicked',
  'check_for_updates_clicked',
  'report_bug_clicked',
  'dictation_prompt_applied',
] as const;

/** Allowed event names; mirrors §13.3 table. */
export type AnalyticsEvent = (typeof ANALYTICS_EVENTS)[number];

/**
 * Property values allowed on a forwarded analytics event. Deliberately
 * primitives only — keeps payloads PII-free by construction (no nested
 * objects, no transcript text) and trivially serializable across IPC.
 */
export type AnalyticsPropertyValue = string | number | boolean | null;

/** Renderer → main payload for the `analytics.track` request channel. */
export interface AnalyticsTrackInput {
  readonly event: AnalyticsEvent;
  readonly properties?: Record<string, AnalyticsPropertyValue>;
}

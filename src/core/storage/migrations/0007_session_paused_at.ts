/**
 * Migration 0007 — record WHEN a session was paused.
 *
 * Both pause states ('paused_by_sleep', 'paused_by_device_loss') previously
 * had no timestamp of their own, so the auto-end sweep keyed its 30-min
 * window off `started_at`. That force-ended a long meeting that had barely
 * slept (e.g. a 45-min meeting asleep for 1 min) and refused to resume it,
 * because `started_at` was already past the threshold. The age check should
 * measure time-since-pause, not time-since-start.
 *
 * `paused_at` (epoch ms) is stamped when a session enters a paused state and
 * cleared when it resumes. NULL on every pre-migration row and on any session
 * that was never paused; the auto-end queries `COALESCE(paused_at, started_at)`
 * so old rows keep the prior behavior.
 *
 * A plain nullable ADD COLUMN — no CHECK-constraint change, so no table
 * rebuild needed (unlike 0002).
 */
export const SQL_V7_SESSION_PAUSED_AT = `
ALTER TABLE sessions ADD COLUMN paused_at INTEGER;
`;

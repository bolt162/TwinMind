/**
 * Migration 0006 — local cache of upcoming calendar events.
 *
 * Holds the Stage-3 "relevant" set from the calendar fetch pipeline (confirmed
 * events the user is an attendee on, starting within the rolling 24h window).
 * It's fully reconciled on every successful fetch (upsert present + delete
 * absent), so cancellations/reschedules propagate here; nothing in this table
 * is authoritative beyond the last successful sync.
 *
 * The DB is already per-user (composeForUser rebuilds it on sign-in), so there
 * is no userId column — cross-user isolation is structural.
 *
 * `event_id` is the Google event id; recurring instances carry distinct ids
 * (e.g. `…_20260518T163000Z`), so each instance is its own row. Times are
 * epoch-ms. `raw_json` keeps the full event for forward-compat / UI use.
 */
export const SQL_V6_CALENDAR_EVENTS = `
CREATE TABLE calendar_events (
  event_id    TEXT PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',
  start_ms    INTEGER NOT NULL,
  end_ms      INTEGER NOT NULL,
  status      TEXT,
  meet_url    TEXT,
  platform    TEXT,
  event_url   TEXT,
  raw_json    TEXT,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_calendar_events_start ON calendar_events(start_ms);
`;

/**
 * CalendarFilter — the pure filtering pipeline (calendar.md §5) plus the
 * adaptive-poll interval (§3) and the reminder-due predicate (§6 Model A).
 *
 * Everything here is a pure function over plain data + an injected `now`, so
 * it's fully unit-testable with no clock/DB/network.
 *
 * Pipeline (per the agreed plan):
 *   Stage 1  drop cancelled            isCancelled !== true && status === 'confirmed'
 *   Stage 2  resolve meeting URL       (CalendarUrlResolver)
 *   Stage A  rolling 24h window        now <= start <= now + 24h
 *      └─ result = local cache (reconciled into calendar_events)
 *   Stage 4  notification candidates   strictly future, sort asc, top-2
 *   Stage 5  recompute adaptive poll interval from the nearest future event
 *
 * NOTE: an attendee-email membership filter ("only events the signed-in user
 * is a guest on") was intentionally removed — it dropped self-created events
 * with no invited guests (Google omits the `attendees` array for those), so a
 * meeting you booked yourself never reminded. The 24h window is the only
 * relevance gate now; the backend already scopes the response to the user's
 * own calendars.
 */

import {
  calendarApiEventSchema,
  DEFAULT_DURATION_MINUTES,
  type CalendarApiEvent,
  type ResolvedCalendarEvent,
} from './CalendarTypes';
import { resolveMeetingUrl } from './CalendarUrlResolver';
import { type Logger, noopLogger } from '@core/observability/Logger';

/** Rolling look-ahead window: events starting within the next 24h. */
export const CALENDAR_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Default reminder lead time (minutes before start). Overridable in settings. */
export const DEFAULT_LEAD_TIME_MINUTES = 5;
/** At most this many concurrent reminder candidates (calendar.md MAX_NOTIFICATIONS). */
export const MAX_NOTIFICATION_CANDIDATES = 2;

// Adaptive poll interval thresholds (§3).
export const POLL_INTERVAL_NEAR_MS = 5 * 60 * 1000; // next meeting ≤ 60 min away
export const POLL_INTERVAL_MID_MS = 15 * 60 * 1000; // next meeting ≤ 180 min away
export const POLL_INTERVAL_FAR_MS = 60 * 60 * 1000; // otherwise / no events

/**
 * Validate + parse raw events from the response envelope. Invalid events are
 * dropped (logged), never thrown — one bad event must not sink the whole fetch.
 */
export function parseApiEvents(raw: ReadonlyArray<unknown>, logger: Logger = noopLogger): CalendarApiEvent[] {
  const out: CalendarApiEvent[] = [];
  let dropped = 0;
  for (const item of raw) {
    const parsed = calendarApiEventSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
    else dropped++;
  }
  if (dropped > 0) logger.warn('calendar: dropped invalid events', { dropped });
  return out;
}

/** Parse an ISO datetime to epoch-ms, or null if unparseable. */
function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Stage 1 + Stage 2: drop cancelled events and resolve each survivor's meeting
 * URL + parsed times. Events with an unparseable `start` are dropped.
 */
export function toResolvedEvents(
  events: ReadonlyArray<CalendarApiEvent>,
  logger: Logger = noopLogger,
): ResolvedCalendarEvent[] {
  const out: ResolvedCalendarEvent[] = [];
  for (const e of events) {
    // Stage 1 — drop cancelled.
    if (e.isCancelled === true) continue;
    if (e.status != null && e.status !== 'confirmed') continue;

    const startMs = parseIsoMs(e.start);
    if (startMs === null) {
      logger.warn('calendar: dropping event with unparseable start', { id: e.id });
      continue;
    }
    const endMs =
      parseIsoMs(e.end) ??
      startMs + (typeof e.durationMinutes === 'number' && e.durationMinutes > 0
        ? e.durationMinutes
        : DEFAULT_DURATION_MINUTES) * 60_000;

    // Stage 2 — resolve a single best meeting URL + platform.
    const { url, platform } = resolveMeetingUrl({
      meetUrl: e.meetUrl,
      location: e.location,
      description: e.description,
    });

    out.push({
      id: e.id,
      title: (e.title ?? '').trim(),
      startMs,
      endMs,
      status: e.status ?? null,
      meetUrl: url,
      platform,
      eventUrl: e.eventUrl ?? null,
      rawJson: JSON.stringify(e),
    });
  }
  return out;
}

/**
 * Stage A: keep events that start within the rolling 24h window
 * (now <= start <= now + 24h). The result is the local cache.
 */
export function filterRelevant(
  events: ReadonlyArray<ResolvedCalendarEvent>,
  opts: { now: number; windowMs?: number },
): ResolvedCalendarEvent[] {
  const windowMs = opts.windowMs ?? CALENDAR_WINDOW_MS;
  const windowEnd = opts.now + windowMs;
  return events.filter((e) => e.startMs >= opts.now && e.startMs <= windowEnd);
}

/**
 * Full fetch-time pipeline: parse → Stage 1+2 → Stage A. Returns the list that
 * becomes the local cache.
 */
export function buildCalendarCache(
  rawEvents: ReadonlyArray<unknown>,
  opts: { now: number; windowMs?: number },
  logger: Logger = noopLogger,
): ResolvedCalendarEvent[] {
  const parsed = parseApiEvents(rawEvents, logger);
  const resolved = toResolvedEvents(parsed, logger);
  return filterRelevant(resolved, opts);
}

/**
 * Stage 4: strictly-future events, soonest first, capped to MAX. Used both for
 * reminder scanning and for the adaptive-interval computation. Generic over any
 * row with a `startMs`.
 */
export function notificationCandidates<T extends { startMs: number }>(
  events: ReadonlyArray<T>,
  now: number,
  max: number = MAX_NOTIFICATION_CANDIDATES,
): T[] {
  return events
    .filter((e) => e.startMs > now)
    .sort((a, b) => a.startMs - b.startMs)
    .slice(0, max);
}

/**
 * Stage 5: tighten the poll interval as the nearest future meeting approaches.
 * 60 min by default, 15 min within 3h, 5 min within 1h.
 */
export function computeAdaptiveIntervalMs(
  events: ReadonlyArray<{ startMs: number }>,
  now: number,
): number {
  const next = notificationCandidates(events, now, 1)[0];
  if (!next) return POLL_INTERVAL_FAR_MS;
  const minutesUntil = (next.startMs - now) / 60_000;
  if (minutesUntil <= 60) return POLL_INTERVAL_NEAR_MS;
  if (minutesUntil <= 180) return POLL_INTERVAL_MID_MS;
  return POLL_INTERVAL_FAR_MS;
}

/**
 * Model A reminder predicate: fire once when 0 < minutesUntilStart ≤ lead.
 * (Strictly-future lower bound so an already-started meeting never reminds.)
 */
export function isWithinLead(startMs: number, now: number, leadMs: number): boolean {
  const until = startMs - now;
  return until > 0 && until <= leadMs;
}

/** Stable dedup key for the "already reminded" set: survives a reschedule. */
export function reminderKey(eventId: string, startMs: number): string {
  return `${eventId}::${startMs}`;
}

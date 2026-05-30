/**
 * CalendarTypes — wire schema + domain types for the calendar-reminder feature.
 *
 * Source of truth for the response shape is the backend's
 * `GET /api/v2/calendar/google` (see `calendar.md` + `calendar_response.json`).
 * The schema is intentionally LENIENT: unknown fields pass through and most
 * fields are optional/nullable so a single malformed event never rejects the
 * whole fetch — the filter pipeline validates each event individually and
 * drops the bad ones (see `CalendarFilter.parseApiEvents`).
 *
 * Two layers of type:
 *   - `CalendarApiEvent`  — what the backend sends (loose, wire-shaped).
 *   - `ResolvedCalendarEvent` — what we keep after Stage 1+2 of the pipeline:
 *      parsed epoch-ms times + a single resolved meeting URL + platform.
 */

import { z } from 'zod';

/** Known meeting platforms we can resolve a join URL for. */
export type MeetingPlatform = 'google_meet' | 'zoom' | 'teams' | 'webex' | 'other';

/** One attendee entry. Only `email` is load-bearing (Check B — see filter). */
export const calendarAttendeeSchema = z
  .object({
    email: z.string(),
    responseStatus: z.string().optional(),
    organizer: z.boolean().optional(),
    name: z.string().optional(),
  })
  .passthrough();

/**
 * A single event as the backend sends it. Loose on purpose — see file header.
 * `start` is the only strictly-required timing field; `end`/`durationMinutes`
 * are fallbacks resolved later.
 */
export const calendarApiEventSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().optional(),
    description: z.string().nullish(),
    eventUrl: z.string().nullish(),
    meetUrl: z.string().nullish(),
    location: z.string().nullish(),
    start: z.string().min(1),
    end: z.string().nullish(),
    durationMinutes: z.number().nullish(),
    attendees: z.array(calendarAttendeeSchema).nullish(),
    status: z.string().nullish(),
    isCancelled: z.boolean().nullish(),
    isRecurring: z.boolean().nullish(),
    isException: z.boolean().nullish(),
    recurringEventId: z.string().nullish(),
  })
  .passthrough();

export type CalendarApiEvent = z.infer<typeof calendarApiEventSchema>;

/** Top-level envelope: `{ events: [...] }`. We validate per-event downstream. */
export const calendarApiResponseSchema = z.object({
  events: z.array(z.unknown()).default([]),
});

/**
 * An event after Stage 1 (drop cancelled) + Stage 2 (resolve URL) of the
 * pipeline. Times are absolute epoch-ms; `meetUrl`/`platform` are the single
 * resolved best join target (null when none could be resolved).
 */
export interface ResolvedCalendarEvent {
  readonly id: string;
  readonly title: string;
  /** Absolute event start, epoch-ms (parsed from the ISO `start`). */
  readonly startMs: number;
  /** Absolute event end, epoch-ms (from `end`, or start + duration fallback). */
  readonly endMs: number;
  readonly status: string | null;
  /** Resolved join URL, or null when the event has no usable meeting link. */
  readonly meetUrl: string | null;
  readonly platform: MeetingPlatform | null;
  /** The Google Calendar event page — fallback "open" target, never a join. */
  readonly eventUrl: string | null;
  /** Full raw event, JSON-stringified for the local cache / forward-compat. */
  readonly rawJson: string;
}

/** Default meeting length (minutes) when neither `end` nor `durationMinutes` is present. */
export const DEFAULT_DURATION_MINUTES = 60;

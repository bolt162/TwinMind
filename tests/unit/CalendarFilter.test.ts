import { describe, it, expect } from 'vitest';
import {
  toResolvedEvents,
  filterRelevant,
  buildCalendarCache,
  notificationCandidates,
  computeAdaptiveIntervalMs,
  isWithinLead,
  reminderKey,
  CALENDAR_WINDOW_MS,
  POLL_INTERVAL_NEAR_MS,
  POLL_INTERVAL_MID_MS,
  POLL_INTERVAL_FAR_MS,
} from '@core/calendar/CalendarFilter';

const NOW = Date.parse('2026-05-18T16:00:00-07:00'); // a fixed "now"

function ev(over: Record<string, unknown>) {
  return {
    id: 'e1',
    title: 'Standup',
    start: '2026-05-18T16:30:00-07:00',
    end: '2026-05-18T17:00:00-07:00',
    attendees: [{ email: 'me@twinmind.com' }],
    status: 'confirmed',
    isCancelled: false,
    ...over,
  };
}

describe('toResolvedEvents — Stage 1 + 2', () => {
  it('drops cancelled + non-confirmed events', () => {
    const out = toResolvedEvents([
      ev({ id: 'a', isCancelled: true }),
      ev({ id: 'b', status: 'cancelled' }),
      ev({ id: 'c' }),
    ] as never);
    expect(out.map((e) => e.id)).toEqual(['c']);
  });

  it('parses ISO times and falls back to a 60-min end when end is missing', () => {
    const [r] = toResolvedEvents([ev({ id: 'c', end: null, durationMinutes: null })] as never);
    expect(r.endMs - r.startMs).toBe(60 * 60_000);
  });

  it('honours durationMinutes when end is missing', () => {
    const [r] = toResolvedEvents([ev({ end: null, durationMinutes: 15 })] as never);
    expect(r.endMs - r.startMs).toBe(15 * 60_000);
  });

  it('drops events with an unparseable start', () => {
    expect(toResolvedEvents([ev({ start: 'nonsense' })] as never)).toEqual([]);
  });
});

describe('filterRelevant — Stage A (rolling 24h window)', () => {
  const resolved = toResolvedEvents([
    ev({ id: 'soon', start: '2026-05-18T16:30:00-07:00' }), // +30m
    ev({ id: 'past', start: '2026-05-18T15:00:00-07:00' }), // -1h
    ev({ id: 'far', start: '2026-05-19T17:00:00-07:00' }), // +25h
    ev({ id: 'edge', start: new Date(NOW + CALENDAR_WINDOW_MS).toISOString() }), // exactly +24h
    // No-attendee / different-attendee events are kept now — relevance is the
    // window only (the attendee-membership filter was removed).
    ev({ id: 'noattendees', start: '2026-05-18T16:45:00-07:00', attendees: undefined }),
    ev({ id: 'otherguest', start: '2026-05-18T16:50:00-07:00', attendees: [{ email: 'other@x.com' }] }),
  ] as never);

  it('keeps every event starting within [now, now+24h], regardless of attendees', () => {
    const kept = filterRelevant(resolved, { now: NOW }).map((e) => e.id);
    expect(kept.sort()).toEqual(['edge', 'noattendees', 'otherguest', 'soon']);
  });

  it('excludes past events and events beyond 24h', () => {
    const kept = filterRelevant(resolved, { now: NOW }).map((e) => e.id);
    expect(kept).not.toContain('past');
    expect(kept).not.toContain('far');
  });
});

describe('buildCalendarCache — full pipeline over raw envelope events', () => {
  it('parses, drops cancelled, resolves links, and applies window + attendee', () => {
    const raw = [
      ev({ id: 'keep', meetUrl: 'https://meet.google.com/abc' }),
      ev({ id: 'cancelled', isCancelled: true }),
      { not: 'an event' },
    ];
    const cache = buildCalendarCache(raw, { now: NOW });
    expect(cache.map((e) => e.id)).toEqual(['keep']);
    expect(cache[0].platform).toBe('google_meet');
  });
});

describe('notificationCandidates / adaptive interval / lead predicate', () => {
  it('returns strictly-future events soonest-first, capped', () => {
    const events = [
      { startMs: NOW - 1000 },
      { startMs: NOW + 5000 },
      { startMs: NOW + 1000 },
      { startMs: NOW + 9000 },
    ];
    expect(notificationCandidates(events, NOW, 2).map((e) => e.startMs)).toEqual([
      NOW + 1000,
      NOW + 5000,
    ]);
  });

  it('tightens the poll interval as the nearest meeting approaches', () => {
    expect(computeAdaptiveIntervalMs([{ startMs: NOW + 30 * 60_000 }], NOW)).toBe(POLL_INTERVAL_NEAR_MS);
    expect(computeAdaptiveIntervalMs([{ startMs: NOW + 120 * 60_000 }], NOW)).toBe(POLL_INTERVAL_MID_MS);
    expect(computeAdaptiveIntervalMs([{ startMs: NOW + 600 * 60_000 }], NOW)).toBe(POLL_INTERVAL_FAR_MS);
    expect(computeAdaptiveIntervalMs([], NOW)).toBe(POLL_INTERVAL_FAR_MS);
  });

  it('isWithinLead is exclusive of the past and inclusive of the lead edge', () => {
    const lead = 5 * 60_000;
    expect(isWithinLead(NOW + 4 * 60_000, NOW, lead)).toBe(true);
    expect(isWithinLead(NOW + 5 * 60_000, NOW, lead)).toBe(true); // edge inclusive
    expect(isWithinLead(NOW + 6 * 60_000, NOW, lead)).toBe(false);
    expect(isWithinLead(NOW, NOW, lead)).toBe(false); // already started
  });

  it('reminderKey is stable + start-scoped so a reschedule re-arms', () => {
    expect(reminderKey('e1', 123)).toBe('e1::123');
    expect(reminderKey('e1', 123)).not.toBe(reminderKey('e1', 456));
  });
});

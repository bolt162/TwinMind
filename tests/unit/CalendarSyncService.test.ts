import { describe, it, expect, vi } from 'vitest';
import { FakeClock } from '@core/util/Clock';
import { CalendarSyncService } from '@core/calendar/CalendarSyncService';
import type { JobStore, CalendarEventRow, CalendarEventInput } from '@core/storage/JobStore';
import type { CalendarFetchOutcome, ICalendarClient } from '@core/calendar/TwinMindCalendarClient';

/** Minimal in-memory stand-in for the JobStore methods the service touches. */
class FakeStore {
  kv = new Map<string, string>();
  events: CalendarEventRow[] = [];

  getKv(k: string) {
    return this.kv.get(k);
  }
  setKv(k: string, v: string) {
    this.kv.set(k, v);
  }
  listCalendarEvents(): CalendarEventRow[] {
    return [...this.events].sort((a, b) => a.start_ms - b.start_ms);
  }
  reconcileCalendarEvents(inputs: ReadonlyArray<CalendarEventInput>) {
    const keep = new Set(inputs.map((i) => i.event_id));
    const deleted = this.events.filter((e) => !keep.has(e.event_id));
    this.events = this.events.filter((e) => keep.has(e.event_id));
    for (const i of inputs) {
      const row: CalendarEventRow = { ...i, updated_at: 0 };
      const idx = this.events.findIndex((e) => e.event_id === i.event_id);
      if (idx >= 0) this.events[idx] = row;
      else this.events.push(row);
    }
    return { deleted };
  }
  deleteCalendarEventsStartedBefore(ms: number): CalendarEventRow[] {
    const stale = this.events.filter((e) => e.start_ms < ms);
    this.events = this.events.filter((e) => e.start_ms >= ms);
    return stale;
  }
}

const NOW = Date.parse('2026-05-18T16:00:00-07:00');

function rawEvent(over: Record<string, unknown> = {}) {
  return {
    id: 'e1',
    title: 'Standup',
    start: new Date(NOW + 3 * 60_000).toISOString(), // +3 min → within a 5-min lead
    end: new Date(NOW + 33 * 60_000).toISOString(),
    attendees: [{ email: 'me@x.com' }],
    status: 'confirmed',
    isCancelled: false,
    meetUrl: 'https://meet.google.com/abc',
    ...over,
  };
}

function makeService(store: FakeStore, fetchEvents: () => Promise<CalendarFetchOutcome>) {
  const client: ICalendarClient = { fetchEvents: vi.fn(fetchEvents) };
  const svc = new CalendarSyncService({
    client,
    store: store as unknown as JobStore,
    clock: new FakeClock(NOW),
    isFeatureEnabled: () => true,
    areNotificationsEnabled: () => true,
    isAuthenticated: () => true,
    getLeadTimeMinutes: () => 5,
  });
  return svc;
}

/** Drive the private fetch routine deterministically and await it. */
function runCheck(svc: CalendarSyncService): Promise<void> {
  return (svc as unknown as {
    checkCalendar(o: { bypassCooldown: boolean; trigger: string }): Promise<void>;
  }).checkCalendar({ bypassCooldown: true, trigger: 'manual' });
}

describe('CalendarSyncService', () => {
  it('emits reminder_due once for an event within the lead window, then dedups', async () => {
    const store = new FakeStore();
    const svc = makeService(store, async () => ({ kind: 'ok', events: [rawEvent()] }));
    const due = vi.fn();
    svc.onReminderDue(due);

    await runCheck(svc);
    await runCheck(svc); // same event still due, already notified

    expect(due).toHaveBeenCalledTimes(1);
    expect(due.mock.calls[0][0]).toMatchObject({
      eventId: 'e1',
      meetUrl: 'https://meet.google.com/abc',
      platform: 'google_meet',
    });
  });

  it('suppresses reminders while notifications are off, then re-fires when re-enabled', async () => {
    const store = new FakeStore();
    let notificationsOn = false;
    const client: ICalendarClient = {
      fetchEvents: vi.fn(async () => ({ kind: 'ok', events: [rawEvent()] })),
    };
    const svc = new CalendarSyncService({
      client,
      store: store as unknown as JobStore,
      clock: new FakeClock(NOW),
      isFeatureEnabled: () => true,
      areNotificationsEnabled: () => notificationsOn,
      isAuthenticated: () => true,
      getLeadTimeMinutes: () => 5,
    });
    const due = vi.fn();
    svc.onReminderDue(due);

    // Off: the sync still runs (event is cached) but no reminder fires, and the
    // dedup is NOT consumed.
    await runCheck(svc);
    expect(due).not.toHaveBeenCalled();
    expect(store.events).toHaveLength(1);

    // Re-enabled: the in-window reminder re-surfaces immediately.
    notificationsOn = true;
    svc.scanRemindersNow();
    expect(due).toHaveBeenCalledTimes(1);
    expect(due.mock.calls[0][0]).toMatchObject({ eventId: 'e1' });
  });

  it('stores the relevant events in the cache', async () => {
    const store = new FakeStore();
    const svc = makeService(store, async () => ({ kind: 'ok', events: [rawEvent()] }));
    await runCheck(svc);
    expect(store.events.map((e) => e.event_id)).toEqual(['e1']);
  });

  it('emits reminder_expired when a still-future event disappears (cancelled)', async () => {
    const store = new FakeStore();
    let events = [rawEvent({ start: new Date(NOW + 60 * 60_000).toISOString() })]; // +60m, future
    const svc = makeService(store, async () => ({ kind: 'ok', events }));
    const expired = vi.fn();
    svc.onReminderExpired(expired);

    await runCheck(svc); // stores e1
    events = []; // cancelled / removed
    await runCheck(svc);

    expect(expired).toHaveBeenCalledWith('e1');
    expect(store.events).toEqual([]);
  });

  it('keeps the last good cache on a non-ok fetch', async () => {
    const store = new FakeStore();
    let outcome: CalendarFetchOutcome = { kind: 'ok', events: [rawEvent()] };
    const svc = makeService(store, async () => outcome);
    await runCheck(svc);
    expect(store.events).toHaveLength(1);

    outcome = { kind: 'network' };
    await runCheck(svc);
    expect(store.events).toHaveLength(1); // untouched
  });

  it('does nothing when the feature is disabled', async () => {
    const store = new FakeStore();
    const client: ICalendarClient = { fetchEvents: vi.fn(async () => ({ kind: 'ok', events: [rawEvent()] })) };
    const svc = new CalendarSyncService({
      client,
      store: store as unknown as JobStore,
      clock: new FakeClock(NOW),
      isFeatureEnabled: () => false,
      areNotificationsEnabled: () => true,
      isAuthenticated: () => true,
      getLeadTimeMinutes: () => 5,
    });
    await runCheck(svc);
    expect(client.fetchEvents).not.toHaveBeenCalled();
    expect(store.events).toEqual([]);
  });
});

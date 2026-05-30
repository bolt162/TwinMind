import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { MIGRATIONS } from '@core/storage/migrations';
import { prepareDatabase } from '@core/storage/Migrator';
import { JobStore, type CalendarEventInput } from '@core/storage/JobStore';
import { FakeClock } from '@core/util/Clock';

function setup() {
  const db = new Database(':memory:');
  prepareDatabase(db, MIGRATIONS);
  const store = new JobStore(db, new FakeClock(1_000_000));
  return { db, store };
}

function ev(over: Partial<CalendarEventInput> = {}): CalendarEventInput {
  return {
    event_id: 'e1',
    title: 'Standup',
    start_ms: 5_000_000,
    end_ms: 6_000_000,
    status: 'confirmed',
    meet_url: 'https://meet.google.com/abc',
    platform: 'google_meet',
    event_url: null,
    raw_json: '{}',
    ...over,
  };
}

describe('JobStore — calendar_events reconcile', () => {
  let store: JobStore;
  beforeEach(() => {
    store = setup().store;
  });

  it('upserts new events and lists them by start', () => {
    store.reconcileCalendarEvents([ev({ event_id: 'b', start_ms: 200 }), ev({ event_id: 'a', start_ms: 100 })]);
    expect(store.listCalendarEvents().map((e) => e.event_id)).toEqual(['a', 'b']);
  });

  it('updates an existing event in place (title/time change)', () => {
    store.reconcileCalendarEvents([ev({ event_id: 'a', title: 'Old', start_ms: 100 })]);
    store.reconcileCalendarEvents([ev({ event_id: 'a', title: 'New', start_ms: 999 })]);
    const rows = store.listCalendarEvents();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_id: 'a', title: 'New', start_ms: 999 });
  });

  it('deletes events no longer in the new set and returns them (cancellation)', () => {
    store.reconcileCalendarEvents([ev({ event_id: 'a' }), ev({ event_id: 'b' })]);
    const { deleted } = store.reconcileCalendarEvents([ev({ event_id: 'a' })]);
    expect(deleted.map((d) => d.event_id)).toEqual(['b']);
    expect(store.listCalendarEvents().map((e) => e.event_id)).toEqual(['a']);
  });

  it('prunes events started before a cutoff and returns them', () => {
    store.reconcileCalendarEvents([
      ev({ event_id: 'past', start_ms: 100 }),
      ev({ event_id: 'future', start_ms: 10_000 }),
    ]);
    const pruned = store.deleteCalendarEventsStartedBefore(5_000);
    expect(pruned.map((p) => p.event_id)).toEqual(['past']);
    expect(store.listCalendarEvents().map((e) => e.event_id)).toEqual(['future']);
  });
});

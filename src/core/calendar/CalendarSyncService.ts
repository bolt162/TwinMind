/**
 * CalendarSyncService — fetch triggers, cooldown/skip rules, cache
 * reconciliation, adaptive polling, and the Model-A reminder ticker.
 *
 * UI-agnostic (mirrors MeetingDetectionService): composition wires it up,
 * `start()`/`stop()` are lifecycle hooks, and it emits `reminder_due` /
 * `reminder_expired` events that main routes into the NotificationCenter.
 *
 * Triggers (calendar.md §1, adapted to Electron timers):
 *   - start()           → one immediate check, cooldown bypassed
 *   - adaptive poll      → 5 / 15 / 60 min depending on nearest meeting (§3)
 *   - local midnight + 07:00 daily refresh
 *   - checkNow('wake')   → main calls this on powerMonitor 'resume'
 *   - checkNow('manual') → manual refresh (Settings)
 *
 * Reminder firing is DECOUPLED from fetching: a fixed-cadence ticker scans the
 * local cache against the clock, so a meeting that's 4 min out reminds even if
 * the last fetch was 10 min ago. The ticker also prunes started/over events.
 *
 * Failure rule: on any non-200 the cache + timestamps are left untouched (the
 * client returns a non-'ok' outcome) so the last good data keeps serving.
 */

import { EventEmitter } from 'node:events';
import type { JobStore } from '@core/storage/JobStore';
import type { Clock } from '@core/util/Clock';
import { type Logger, noopLogger } from '@core/observability/Logger';
import type { ICalendarClient } from './TwinMindCalendarClient';
import type { MeetingPlatform } from './CalendarTypes';
import {
  buildCalendarCache,
  computeAdaptiveIntervalMs,
  isWithinLead,
  reminderKey,
  CALENDAR_WINDOW_MS,
  DEFAULT_LEAD_TIME_MINUTES,
  MAX_NOTIFICATION_CANDIDATES,
  POLL_INTERVAL_FAR_MS,
} from './CalendarFilter';

/** Global cooldown between fetches; manual/wake/start bypass it. */
export const COOLDOWN_MS = 5 * 60 * 1000;
/** Skip the routine poll's network call if the cache was updated within this. */
export const SKIP_IF_UPDATED_WITHIN_MS = 3 * 60 * 60 * 1000;
/** Reminder-scan + cache-prune cadence. */
export const REMINDER_TICK_MS = 30 * 1000;
/** Bounds for the user-configured lead time. */
const MIN_LEAD_MINUTES = 1;
const MAX_LEAD_MINUTES = 120;

const KV_LAST_API_CALL = 'calendar:lastApiCallAt';
const KV_LAST_UPDATE = 'calendar:lastUpdateAt';
const KV_NOTIFIED_KEYS = 'calendar:notifiedKeys';

/** Payload emitted when a reminder becomes due. */
export interface CalendarReminderEvent {
  readonly eventId: string;
  readonly title: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly meetUrl: string | null;
  readonly platform: MeetingPlatform | null;
}

export type CalendarSyncTrigger = 'start' | 'poll' | 'midnight' | 'morning' | 'wake' | 'manual';

export interface CalendarSyncServiceDeps {
  readonly client: ICalendarClient;
  readonly store: JobStore;
  readonly clock: Clock;
  /** Live predicate — cfg.calendar.enabled. */
  readonly isFeatureEnabled: () => boolean;
  /**
   * Live predicate — cfg.notifications.enabled (the global in-app notification
   * master switch). Gates reminder *firing* only: when off, scanReminders
   * neither emits nor marks the reminder as notified, so it re-fires once the
   * switch is back on. Fetching/reconciling/pruning run regardless.
   */
  readonly areNotificationsEnabled: () => boolean;
  /** Live predicate — authProvider.isAuthenticated(). */
  readonly isAuthenticated: () => boolean;
  /** Live lead-time minutes (cfg.calendar.leadTimeMinutes). */
  readonly getLeadTimeMinutes: () => number;
  readonly logger?: Logger;
}

export class CalendarSyncService {
  private readonly emitter = new EventEmitter();
  private readonly logger: Logger;
  private readonly notified: Set<string>;

  private pollTimer: NodeJS.Timeout | null = null;
  private midnightTimer: NodeJS.Timeout | null = null;
  private morningTimer: NodeJS.Timeout | null = null;
  private reminderTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  /** Guards against overlapping fetches (a slow fetch + a new trigger). */
  private fetchInFlight = false;

  constructor(private readonly deps: CalendarSyncServiceDeps) {
    this.logger = deps.logger ?? noopLogger;
    this.notified = this.loadNotifiedKeys();
  }

  /** Begin syncing. One immediate check (cooldown bypassed) + arm all timers. */
  start(): void {
    this.disposed = false;
    this.armReminderTicker();
    this.armDailyTimers();
    this.armPollTimer(this.deps.clock.now());
    void this.checkCalendar({ bypassCooldown: true, trigger: 'start' });
  }

  /** Tear down all timers. Idempotent. */
  stop(): void {
    this.disposed = true;
    for (const t of [this.pollTimer, this.midnightTimer, this.morningTimer, this.reminderTimer]) {
      if (t) clearTimeout(t);
    }
    this.pollTimer = this.midnightTimer = this.morningTimer = this.reminderTimer = null;
  }

  /** Force a check now (cooldown bypassed). Used for wake + manual refresh. */
  checkNow(trigger: CalendarSyncTrigger): void {
    void this.checkCalendar({ bypassCooldown: true, trigger });
  }

  /**
   * Re-run the reminder scan immediately. Called when the notifications master
   * switch flips back on, so any reminder still inside its lead window
   * re-surfaces at once instead of waiting for the next ticker pass.
   */
  scanRemindersNow(): void {
    if (this.disposed) return;
    this.scanReminders(this.deps.clock.now());
  }

  onReminderDue(cb: (e: CalendarReminderEvent) => void): () => void {
    this.emitter.on('reminder_due', cb);
    return () => this.emitter.off('reminder_due', cb);
  }

  /** Fires with an eventId when a reminder's event was cancelled/removed. */
  onReminderExpired(cb: (eventId: string) => void): () => void {
    this.emitter.on('reminder_expired', cb);
    return () => this.emitter.off('reminder_expired', cb);
  }

  // ─── Core routine ──────────────────────────────────────────────────────────

  private async checkCalendar(opts: { bypassCooldown: boolean; trigger: CalendarSyncTrigger }): Promise<void> {
    if (this.disposed) return;
    if (!this.deps.isFeatureEnabled()) return;
    if (!this.deps.isAuthenticated()) return;
    if (this.fetchInFlight) return;

    const now = this.deps.clock.now();
    if (!opts.bypassCooldown) {
      const lastCall = this.getNumberKv(KV_LAST_API_CALL);
      if (lastCall !== null && now - lastCall < COOLDOWN_MS) return;
      // Skip rule: nothing pending AND last successful update was recent.
      const lastUpdate = this.getNumberKv(KV_LAST_UPDATE);
      if (!this.hasPendingEvents(now) && lastUpdate !== null && now - lastUpdate < SKIP_IF_UPDATED_WITHIN_MS) {
        return;
      }
    }

    // Stamp BEFORE awaiting so two triggers firing together can't double-fetch.
    this.setNumberKv(KV_LAST_API_CALL, now);
    this.fetchInFlight = true;
    try {
      const outcome = await this.deps.client.fetchEvents();
      if (this.disposed) return;
      if (outcome.kind !== 'ok') {
        // 'auth' | 'server' | 'network' → keep last good cache, retry next tick.
        this.logger.info('calendar: fetch non-ok; keeping cache', { kind: outcome.kind, trigger: opts.trigger });
        return;
      }

      const fetchNow = this.deps.clock.now();
      const cache = buildCalendarCache(outcome.events, { now: fetchNow }, this.logger);
      const { deleted } = this.deps.store.reconcileCalendarEvents(
        cache.map((e) => ({
          event_id: e.id,
          title: e.title,
          start_ms: e.startMs,
          end_ms: e.endMs,
          status: e.status,
          meet_url: e.meetUrl,
          platform: e.platform,
          event_url: e.eventUrl,
          raw_json: e.rawJson,
        })),
      );
      this.setNumberKv(KV_LAST_UPDATE, fetchNow);

      // A deleted event that was still in the future = a genuine
      // cancellation/reschedule-away → pull any live card. Events that merely
      // started (start_ms <= now) are left to the NotificationCenter's grace.
      for (const row of deleted) {
        if (row.start_ms > fetchNow) this.emitter.emit('reminder_expired', row.event_id);
      }

      this.pruneNotifiedKeys(fetchNow);
      this.armPollTimer(fetchNow);
      this.scanReminders(fetchNow);
      this.logger.info('calendar: synced', { count: cache.length, deleted: deleted.length });
    } catch (err) {
      this.logger.warn('calendar: check failed', { message: err instanceof Error ? err.message : String(err) });
    } finally {
      this.fetchInFlight = false;
    }
  }

  // ─── Reminder ticker ─────────────────────────────────────────────────────────

  private armReminderTicker(): void {
    if (this.reminderTimer) clearTimeout(this.reminderTimer);
    const tick = () => {
      if (this.disposed) return;
      const now = this.deps.clock.now();
      this.scanReminders(now);
      this.pruneCache(now);
      this.reminderTimer = setTimeout(tick, REMINDER_TICK_MS);
    };
    this.reminderTimer = setTimeout(tick, REMINDER_TICK_MS);
  }

  /** Fire `reminder_due` for any future cache event now within the lead window. */
  private scanReminders(now: number): void {
    if (!this.deps.isFeatureEnabled()) return;
    // Master notification switch off → don't fire AND don't consume the dedup,
    // so the reminder re-fires when the switch comes back on (scanRemindersNow).
    if (!this.deps.areNotificationsEnabled()) return;
    const leadMs = this.leadMs();
    const future = this.deps.store
      .listCalendarEvents()
      .filter((e) => e.start_ms > now)
      .sort((a, b) => a.start_ms - b.start_ms)
      .slice(0, MAX_NOTIFICATION_CANDIDATES);
    for (const e of future) {
      if (!isWithinLead(e.start_ms, now, leadMs)) continue;
      const key = reminderKey(e.event_id, e.start_ms);
      if (this.notified.has(key)) continue;
      this.notified.add(key);
      this.persistNotifiedKeys();
      this.emitter.emit('reminder_due', {
        eventId: e.event_id,
        title: e.title,
        startMs: e.start_ms,
        endMs: e.end_ms,
        meetUrl: e.meet_url,
        platform: (e.platform as MeetingPlatform | null) ?? null,
      } satisfies CalendarReminderEvent);
    }
  }

  /** Drop cache rows whose start is in the past (keeps the cache tidy offline). */
  private pruneCache(now: number): void {
    const stale = this.deps.store.deleteCalendarEventsStartedBefore(now);
    if (stale.length > 0) this.logger.info('calendar: pruned past events', { count: stale.length });
  }

  // ─── Timers ──────────────────────────────────────────────────────────────────

  private armPollTimer(now: number): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    const events = this.deps.store.listCalendarEvents().map((e) => ({ startMs: e.start_ms }));
    const interval = this.deps.isFeatureEnabled() ? computeAdaptiveIntervalMs(events, now) : POLL_INTERVAL_FAR_MS;
    this.pollTimer = setTimeout(() => {
      void this.checkCalendar({ bypassCooldown: false, trigger: 'poll' });
    }, interval);
  }

  private armDailyTimers(): void {
    this.midnightTimer = this.scheduleDaily(0, 0, 'midnight');
    this.morningTimer = this.scheduleDaily(7, 0, 'morning');
  }

  /** Schedule a check at the next local HH:MM, then re-arm for the day after. */
  private scheduleDaily(hour: number, minute: number, trigger: CalendarSyncTrigger): NodeJS.Timeout {
    const now = this.deps.clock.now();
    const next = new Date(now);
    next.setHours(hour, minute, 0, 0);
    let delay = next.getTime() - now;
    if (delay <= 0) delay += 24 * 60 * 60 * 1000; // already passed today → tomorrow
    return setTimeout(() => {
      void this.checkCalendar({ bypassCooldown: true, trigger });
      // Re-arm for the next day.
      if (trigger === 'midnight') this.midnightTimer = this.scheduleDaily(hour, minute, trigger);
      else this.morningTimer = this.scheduleDaily(hour, minute, trigger);
    }, delay);
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  private leadMs(): number {
    const raw = this.deps.getLeadTimeMinutes();
    const minutes = Number.isFinite(raw)
      ? Math.min(MAX_LEAD_MINUTES, Math.max(MIN_LEAD_MINUTES, Math.round(raw)))
      : DEFAULT_LEAD_TIME_MINUTES;
    return minutes * 60_000;
  }

  /** Any cached event within the lead window that hasn't been notified yet. */
  private hasPendingEvents(now: number): boolean {
    const leadMs = this.leadMs();
    return this.deps.store
      .listCalendarEvents()
      .some(
        (e) =>
          isWithinLead(e.start_ms, now, leadMs) && !this.notified.has(reminderKey(e.event_id, e.start_ms)),
      );
  }

  private getNumberKv(key: string): number | null {
    const raw = this.deps.store.getKv(key);
    if (raw === undefined) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  private setNumberKv(key: string, value: number): void {
    this.deps.store.setKv(key, String(value));
  }

  private loadNotifiedKeys(): Set<string> {
    const raw = this.deps.store.getKv(KV_NOTIFIED_KEYS);
    if (!raw) return new Set();
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? new Set(arr.filter((x): x is string => typeof x === 'string')) : new Set();
    } catch {
      return new Set();
    }
  }

  private persistNotifiedKeys(): void {
    this.deps.store.setKv(KV_NOTIFIED_KEYS, JSON.stringify([...this.notified]));
  }

  /** Drop notified keys for events that started more than a window ago. */
  private pruneNotifiedKeys(now: number): void {
    const cutoff = now - CALENDAR_WINDOW_MS;
    let changed = false;
    for (const key of [...this.notified]) {
      const startMs = Number(key.slice(key.lastIndexOf('::') + 2));
      if (Number.isFinite(startMs) && startMs < cutoff) {
        this.notified.delete(key);
        changed = true;
      }
    }
    if (changed) this.persistNotifiedKeys();
  }
}

/**
 * TwinMindCalendarClient — fetches the user's calendar from the TwinMind
 * backend.
 *
 * Wire shape:
 *   GET <backendUrl>/api/v2/calendar/google
 *   Authorization: Bearer <firebase id token>
 *   x-vercel-protection-bypass: <token>
 *   Content-Type: application/json
 *
 * Response handling (calendar.md §2): the client returns a discriminated
 * `CalendarFetchOutcome` rather than throwing, so the sync service can apply
 * the "do nothing on non-200, keep last good cache" rule cleanly:
 *   - 200            → { kind: 'ok', events }   (raw, unvalidated event list)
 *   - 401 / 403      → refresh the token ONCE and retry; still 401/403 →
 *                      { kind: 'auth' } (let the caller trigger auth refresh)
 *   - 5xx            → { kind: 'server' }
 *   - network/abort  → { kind: 'network' }
 *
 * Mirrors TwinMindAsrClient's credential strategy (inject getAccessToken +
 * refreshAccessToken) so there's one auth pattern across backend clients.
 */

import { calendarApiResponseSchema } from './CalendarTypes';
import type { TwinMindBackendConfig } from '@core/auth/twinmindBackendConfig';
import { type Logger, noopLogger } from '@core/observability/Logger';

/** What the client needs to mint + refresh tokens. Matches TwinMindAuthProvider. */
export interface CalendarCredentialsProvider {
  getAccessToken(): Promise<string>;
  /** Force-refresh now. Called on the 401/403 path. */
  refreshAccessToken(): Promise<string>;
}

/** Outcome of one fetch attempt. The service branches on `kind`. */
export type CalendarFetchOutcome =
  | { readonly kind: 'ok'; readonly events: ReadonlyArray<unknown> }
  | { readonly kind: 'auth' }
  | { readonly kind: 'server' }
  | { readonly kind: 'network' };

export interface TwinMindCalendarClientDeps {
  readonly config: Pick<TwinMindBackendConfig, 'backendUrl' | 'vercelProtectionBypass'>;
  readonly auth: CalendarCredentialsProvider;
  /** Defaults to `globalThis.fetch`; tests pass a mock. */
  readonly fetchImpl?: typeof globalThis.fetch;
  /** Per-request timeout. Calendar payloads are small; 20 s is generous. */
  readonly timeoutMs?: number;
  readonly logger?: Logger;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const CALENDAR_PATH = '/api/v2/calendar/google';

export interface ICalendarClient {
  fetchEvents(): Promise<CalendarFetchOutcome>;
}

export class TwinMindCalendarClient implements ICalendarClient {
  private readonly config: TwinMindCalendarClientDeps['config'];
  private readonly auth: CalendarCredentialsProvider;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly logger: Logger;

  constructor(deps: TwinMindCalendarClientDeps) {
    this.config = deps.config;
    this.auth = deps.auth;
    const f = deps.fetchImpl ?? globalThis.fetch;
    if (typeof f !== 'function') {
      throw new Error('TwinMindCalendarClient: no fetch impl available (Node < 18?)');
    }
    this.fetchImpl = f;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.logger = deps.logger ?? noopLogger;
  }

  async fetchEvents(): Promise<CalendarFetchOutcome> {
    let accessToken: string;
    try {
      accessToken = await this.auth.getAccessToken();
    } catch (err) {
      this.logger.warn('calendar: getAccessToken failed', { message: describeError(err) });
      return { kind: 'auth' };
    }

    let resp: Response;
    try {
      resp = await this.doRequest(accessToken);
    } catch (err) {
      this.logger.warn('calendar: fetch failed', { message: describeError(err) });
      return { kind: 'network' };
    }

    // One-shot refresh-retry on 401/403.
    if (resp.status === 401 || resp.status === 403) {
      this.logger.info('calendar: 401/403; refreshing token');
      try {
        accessToken = await this.auth.refreshAccessToken();
        resp = await this.doRequest(accessToken);
      } catch (err) {
        this.logger.warn('calendar: token refresh failed', { message: describeError(err) });
        return { kind: 'auth' };
      }
      if (resp.status === 401 || resp.status === 403) return { kind: 'auth' };
    }

    if (resp.status >= 500) return { kind: 'server' };
    if (!resp.ok) {
      // Other 4xx — treat as a soft failure: keep the last good cache, retry
      // next tick. (No event taxonomy needed; the service ignores non-'ok'.)
      this.logger.warn('calendar: non-2xx', { status: resp.status });
      return { kind: 'network' };
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch (err) {
      this.logger.warn('calendar: response not JSON', { message: describeError(err) });
      return { kind: 'network' };
    }

    const parsed = calendarApiResponseSchema.safeParse(body);
    if (!parsed.success) {
      this.logger.warn('calendar: response envelope invalid');
      return { kind: 'network' };
    }
    return { kind: 'ok', events: parsed.data.events };
  }

  private async doRequest(accessToken: string): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(`${this.config.backendUrl}${CALENDAR_PATH}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'x-vercel-protection-bypass': this.config.vercelProtectionBypass,
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

function describeError(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  return 'unknown error';
}

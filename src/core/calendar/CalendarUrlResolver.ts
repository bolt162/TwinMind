/**
 * CalendarUrlResolver — Stage 2 of the filter pipeline: resolve a single best
 * meeting URL + platform for an event.
 *
 * Rules (from calendar.md §5 Stage 2):
 *   1. Gather candidates from `meetUrl`, then URLs scraped out of `location`,
 *      then out of `description`. De-dupe, drop falsy.
 *   2. Pick the FIRST candidate that maps to a known platform (Google Meet,
 *      Zoom, Teams, Webex by hostname). This is what stops us from surfacing a
 *      Notion/Docs link buried in the description as the "join" URL.
 *   3. If none match a known platform, fall back to `meetUrl` (platform
 *      'other') so an unrecognized-but-present link is still joinable.
 *   4. If there's no `meetUrl` either, return { url: null, platform: null } —
 *      the reminder still shows, just without a Join button.
 *
 * Normalization is intentionally light: we return the candidate URL as-is.
 * Zoom direct-join rewriting is a known future enhancement; opening the plain
 * Zoom link already works.
 */

import type { MeetingPlatform } from './CalendarTypes';

/** Hostname → platform table. Matched against the URL's lower-cased host. */
const PLATFORM_HOST_RULES: ReadonlyArray<{ test: RegExp; platform: MeetingPlatform }> = [
  { test: /(^|\.)meet\.google\.com$/, platform: 'google_meet' },
  { test: /(^|\.)zoom\.us$/, platform: 'zoom' },
  { test: /(^|\.)zoom\.com$/, platform: 'zoom' },
  { test: /(^|\.)teams\.microsoft\.com$/, platform: 'teams' },
  { test: /(^|\.)teams\.live\.com$/, platform: 'teams' },
  { test: /(^|\.)webex\.com$/, platform: 'webex' },
];

/**
 * Classify a URL to a known meeting platform by hostname, or null if the URL
 * is unparseable or its host isn't one we recognize.
 */
export function classifyPlatform(url: string): MeetingPlatform | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  for (const rule of PLATFORM_HOST_RULES) {
    if (rule.test.test(host)) return rule.platform;
  }
  return null;
}

/** Extract http(s) URLs from free text (description / location). */
export function extractUrls(text: string | null | undefined): string[] {
  if (!text) return [];
  // Stop at whitespace and common HTML/markup delimiters so we don't swallow a
  // trailing `"`, `<`, or `)` from an `<a href="…">` blob (descriptions are
  // frequently HTML — see the "Engineering Daily Standup" sample event).
  const matches = text.match(/https?:\/\/[^\s"'<>)]+/g);
  return matches ? matches : [];
}

export interface ResolvedUrl {
  readonly url: string | null;
  readonly platform: MeetingPlatform | null;
}

/**
 * Resolve the single best meeting URL + platform for an event's link fields.
 * See the file header for the precedence rules.
 */
export function resolveMeetingUrl(fields: {
  meetUrl?: string | null;
  location?: string | null;
  description?: string | null;
}): ResolvedUrl {
  const candidates = dedupe(
    [
      fields.meetUrl ?? null,
      ...extractUrls(fields.location),
      ...extractUrls(fields.description),
    ].filter((u): u is string => typeof u === 'string' && u.trim().length > 0),
  );

  // Prefer the first known-platform candidate.
  for (const candidate of candidates) {
    const platform = classifyPlatform(candidate);
    if (platform) return { url: candidate, platform };
  }

  // Fall back to an explicit (but unrecognized) meetUrl, if present.
  const meetUrl = fields.meetUrl?.trim();
  if (meetUrl) return { url: meetUrl, platform: 'other' };

  return { url: null, platform: null };
}

function dedupe(items: string[]): string[] {
  return [...new Set(items)];
}

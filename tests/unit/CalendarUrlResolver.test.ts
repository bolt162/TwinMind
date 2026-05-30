import { describe, it, expect } from 'vitest';
import {
  classifyPlatform,
  extractUrls,
  resolveMeetingUrl,
} from '@core/calendar/CalendarUrlResolver';

describe('classifyPlatform', () => {
  it('maps known hosts', () => {
    expect(classifyPlatform('https://meet.google.com/abc-defg-hij')).toBe('google_meet');
    expect(classifyPlatform('https://us02web.zoom.us/j/123')).toBe('zoom');
    expect(classifyPlatform('https://teams.microsoft.com/l/meetup-join/x')).toBe('teams');
    expect(classifyPlatform('https://acme.webex.com/meet/room')).toBe('webex');
  });

  it('returns null for unknown hosts and garbage', () => {
    expect(classifyPlatform('https://www.notion.so/page')).toBeNull();
    expect(classifyPlatform('not a url')).toBeNull();
  });
});

describe('extractUrls', () => {
  it('pulls urls out of HTML descriptions without trailing markup', () => {
    const html = '<a href="https://www.notion.so/x?v=1" target="_blank">board</a><br>more';
    expect(extractUrls(html)).toEqual(['https://www.notion.so/x?v=1']);
  });
  it('handles null/empty', () => {
    expect(extractUrls(null)).toEqual([]);
    expect(extractUrls('')).toEqual([]);
  });
});

describe('resolveMeetingUrl', () => {
  it('prefers a known-platform meetUrl', () => {
    expect(resolveMeetingUrl({ meetUrl: 'https://meet.google.com/abc' })).toEqual({
      url: 'https://meet.google.com/abc',
      platform: 'google_meet',
    });
  });

  it('ignores noise URLs in the description when meetUrl is the real link', () => {
    // Mirrors the "Engineering Daily Standup" sample: a Notion link in the
    // description must NOT win over the actual Meet link.
    const res = resolveMeetingUrl({
      meetUrl: 'https://meet.google.com/nzp-yigc-sqp',
      description: '<a href="https://www.notion.so/board">Task board</a>',
    });
    expect(res).toEqual({ url: 'https://meet.google.com/nzp-yigc-sqp', platform: 'google_meet' });
  });

  it('scrapes a known-platform link from the description when meetUrl is absent', () => {
    const res = resolveMeetingUrl({
      meetUrl: null,
      description: 'Join here https://us02web.zoom.us/j/999 thanks',
    });
    expect(res).toEqual({ url: 'https://us02web.zoom.us/j/999', platform: 'zoom' });
  });

  it('falls back to an unrecognized meetUrl as platform "other"', () => {
    const res = resolveMeetingUrl({ meetUrl: 'https://example.com/room/42' });
    expect(res).toEqual({ url: 'https://example.com/room/42', platform: 'other' });
  });

  it('returns null url when there is no link at all', () => {
    expect(resolveMeetingUrl({ meetUrl: null, description: 'no links here' })).toEqual({
      url: null,
      platform: null,
    });
  });
});

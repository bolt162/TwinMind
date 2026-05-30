import { describe, it, expect, vi } from 'vitest';
import { TwinMindCalendarClient } from '@core/calendar/TwinMindCalendarClient';

const config = { backendUrl: 'https://api.example.com', vercelProtectionBypass: 'bypass' };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function makeAuth() {
  return {
    getAccessToken: vi.fn().mockResolvedValue('tok-1'),
    refreshAccessToken: vi.fn().mockResolvedValue('tok-2'),
  };
}

describe('TwinMindCalendarClient', () => {
  it('returns ok with the events array on 200 + sends auth/bypass headers', async () => {
    const auth = makeAuth();
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ events: [{ id: 'a' }] }));
    const client = new TwinMindCalendarClient({ config, auth, fetchImpl });

    const res = await client.fetchEvents();
    expect(res).toEqual({ kind: 'ok', events: [{ id: 'a' }] });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.example.com/api/v2/calendar/google');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-1');
    expect((init.headers as Record<string, string>)['x-vercel-protection-bypass']).toBe('bypass');
  });

  it('refreshes once on 401 then retries with the new token', async () => {
    const auth = makeAuth();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(jsonResponse({ events: [] }));
    const client = new TwinMindCalendarClient({ config, auth, fetchImpl });

    const res = await client.fetchEvents();
    expect(res.kind).toBe('ok');
    expect(auth.refreshAccessToken).toHaveBeenCalledTimes(1);
    expect((fetchImpl.mock.calls[1][1].headers as Record<string, string>).Authorization).toBe('Bearer tok-2');
  });

  it('returns auth when still 401 after the refresh', async () => {
    const auth = makeAuth();
    const fetchImpl = vi.fn().mockResolvedValue(new Response('', { status: 401 }));
    const client = new TwinMindCalendarClient({ config, auth, fetchImpl });
    expect(await client.fetchEvents()).toEqual({ kind: 'auth' });
  });

  it('classifies 5xx as server and a thrown fetch as network', async () => {
    const auth = makeAuth();
    const server = new TwinMindCalendarClient({
      config,
      auth,
      fetchImpl: vi.fn().mockResolvedValue(new Response('', { status: 503 })),
    });
    expect((await server.fetchEvents()).kind).toBe('server');

    const net = new TwinMindCalendarClient({
      config,
      auth,
      fetchImpl: vi.fn().mockRejectedValue(new Error('offline')),
    });
    expect((await net.fetchEvents()).kind).toBe('network');
  });

  it('returns auth (not a crash) when token minting fails', async () => {
    const auth = {
      getAccessToken: vi.fn().mockRejectedValue(new Error('not signed in')),
      refreshAccessToken: vi.fn(),
    };
    const client = new TwinMindCalendarClient({ config, auth, fetchImpl: vi.fn() });
    expect(await client.fetchEvents()).toEqual({ kind: 'auth' });
  });
});

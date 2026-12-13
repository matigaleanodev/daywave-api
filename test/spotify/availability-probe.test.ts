import { describe, expect, it, vi } from 'vitest';
import { HttpError } from '../../src/shared/resilient-fetch.ts';
import {
  createSpotifyAvailabilityProbe,
  DEFAULT_RETRY_AFTER_MS,
  MAX_RETRY_AFTER_MS,
  parseRetryAfter,
} from '../../src/spotify/availability-probe.ts';
import { SpotifyAuthError } from '../../src/spotify/errors.ts';

// Todo simulado: ninguna prueba llama a Spotify.
const TRACK = '4uLU6hMCjMI75M1A2tKUQC';
const NOW = Date.parse('2027-01-02T10:00:00Z');
const tokens = { getAccessToken: vi.fn(async () => 'token') };

const respond = (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
  vi.fn(
    async () =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers }),
  );

const probeWith = (
  fetch: typeof globalThis.fetch,
  extra: Partial<Parameters<typeof createSpotifyAvailabilityProbe>[0]> = {},
) => createSpotifyAvailabilityProbe({ tokens, fetch, now: () => NOW, ...extra });

describe('parseRetryAfter', () => {
  it('acepta segundos y fechas, usa 60 s si falta y no pasa de siete días', () => {
    expect(parseRetryAfter('120', NOW)).toBe(120_000);
    expect(parseRetryAfter(new Date(NOW + 30_000).toUTCString(), NOW)).toBe(30_000);
    expect(parseRetryAfter(null, NOW)).toBe(DEFAULT_RETRY_AFTER_MS);
    expect(parseRetryAfter('basura', NOW)).toBe(DEFAULT_RETRY_AFTER_MS);
    expect(parseRetryAfter('83238', NOW)).toBe(83_238_000);
    expect(parseRetryAfter(String(30 * 86_400), NOW)).toBe(MAX_RETRY_AFTER_MS);
  });
});

describe('createSpotifyAvailabilityProbe', () => {
  it('pregunta por la pista con el mercado de Argentina y sin seguir redirecciones', async () => {
    const fetch = respond(200, { id: TRACK, is_playable: true });
    expect(await probeWith(fetch).check(TRACK)).toEqual({ kind: 'ok', relinked: false });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.spotify.com/v1/tracks/${TRACK}?market=AR`);
    expect(init.redirect).toBe('manual');
    expect(init.headers).toEqual({ authorization: 'Bearer token' });
  });

  it('una pista reenlazada se reproduce igual', async () => {
    const fetch = respond(200, {
      id: 'otraPista0000000000000',
      is_playable: true,
      linked_from: { id: TRACK },
    });
    expect(await probeWith(fetch).check(TRACK)).toEqual({ kind: 'ok', relinked: true });
  });

  it('404 y no reproducible son negativas', async () => {
    expect(await probeWith(respond(404)).check(TRACK)).toEqual({
      kind: 'negative',
      reason: 'not-found',
    });
    expect(await probeWith(respond(200, { id: TRACK, is_playable: false })).check(TRACK)).toEqual({
      kind: 'negative',
      reason: 'not-playable',
    });
  });

  it('429 devuelve la espera de Retry-After y no reintenta', async () => {
    const fetch = respond(429, {}, { 'retry-after': '83238' });
    expect(await probeWith(fetch).check(TRACK)).toEqual({
      kind: 'rate-limited',
      retryAfterMs: 83_238_000,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('5xx, 401/403, cuerpos raros y caídas de red no concluyen', async () => {
    expect(await probeWith(respond(503)).check(TRACK)).toEqual({
      kind: 'inconclusive',
      reason: 'server-error',
    });
    expect(await probeWith(respond(401)).check(TRACK)).toEqual({
      kind: 'inconclusive',
      reason: 'auth',
    });
    expect(await probeWith(respond(302)).check(TRACK)).toEqual({
      kind: 'inconclusive',
      reason: 'invalid',
    });
    expect(await probeWith(respond(200, 'no json')).check(TRACK)).toEqual({
      kind: 'inconclusive',
      reason: 'invalid',
    });
    expect(await probeWith(respond(200, { id: TRACK })).check(TRACK)).toEqual({
      kind: 'inconclusive',
      reason: 'invalid',
    });
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await probeWith(down).check(TRACK)).toEqual({ kind: 'inconclusive', reason: 'network' });
    const slow = vi.fn(async () => {
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    });
    expect(await probeWith(slow).check(TRACK)).toEqual({ kind: 'inconclusive', reason: 'timeout' });
  });

  it('un ID que no es de Spotify no llega a la red', async () => {
    const fetch = respond(200);
    expect(await probeWith(fetch).check('../me')).toEqual({
      kind: 'inconclusive',
      reason: 'invalid',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('un 429 al pedir el token también bloquea, con su espera si la trae', async () => {
    const fetch = respond(200);
    const limited = {
      getAccessToken: async () => {
        throw new HttpError('rate-limited', 'token', { status: 429, retryAfterMs: 5_000 });
      },
    };
    expect(await probeWith(fetch, { tokens: limited }).check(TRACK)).toEqual({
      kind: 'rate-limited',
      retryAfterMs: 5_000,
    });
    const wrapped = {
      getAccessToken: async () => {
        throw new SpotifyAuthError('unavailable', 'Spotify token failed: rate-limited (HTTP 429)');
      },
    };
    expect(await probeWith(fetch, { tokens: wrapped }).check(TRACK)).toEqual({
      kind: 'rate-limited',
      retryAfterMs: DEFAULT_RETRY_AFTER_MS,
    });
    const rejected = {
      getAccessToken: async () => {
        throw new SpotifyAuthError('invalid_client', 'Spotify rejected the credentials (HTTP 400)');
      },
    };
    expect(await probeWith(fetch, { tokens: rejected }).check(TRACK)).toEqual({
      kind: 'inconclusive',
      reason: 'auth',
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

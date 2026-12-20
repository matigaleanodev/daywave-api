import { describe, expect, it } from 'vitest';
import type {
  PlaybackQuery,
  PlaybackResolver,
  Resolution,
  ResolveScope,
} from '../../src/links/playback.ts';
import {
  AVAILABLE_TTL_MS,
  createCachedResolver,
  NEGATIVE_TTL_MS,
} from '../../src/links/resolution-cache.ts';

const QUERY: PlaybackQuery = { title: 'Faro Azul', artist: 'Los Inventados', isrcs: [] };
const AVAILABLE: Resolution = { kind: 'available', trackId: `${'x'.repeat(21)}1` };

/** Resolvedor simulado: cada llamada consume la respuesta siguiente y una "solicitud" HTTP. */
function scripted(answers: (Resolution | Error)[], requestsPerResolve = 1) {
  let calls = 0;
  const resolver: PlaybackResolver = {
    async resolve(_query, scope?: ResolveScope) {
      const answer = answers[Math.min(calls, answers.length - 1)] as Resolution | Error;
      calls += 1;
      for (let i = 0; i < requestsPerResolve; i += 1) scope?.beforeRequest?.();
      await Promise.resolve();
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { resolver, calls: () => calls };
}

function clock(start = 1_000_000) {
  let at = start;
  return { now: () => at, advance: (ms: number) => (at += ms) };
}

describe('caché de resoluciones', () => {
  it('una disponible se reutiliza hasta su vencimiento y después se vuelve a resolver', async () => {
    const time = clock();
    const { resolver, calls } = scripted([AVAILABLE]);
    const cache = createCachedResolver({ resolver, now: time.now });
    expect(await cache.resolve('rec-1|', QUERY)).toEqual(AVAILABLE);
    time.advance(AVAILABLE_TTL_MS - 1);
    expect(await cache.resolve('rec-1|', QUERY)).toEqual(AVAILABLE);
    expect(calls()).toBe(1);
    time.advance(1);
    await cache.resolve('rec-1|', QUERY);
    expect(calls()).toBe(2);
  });

  it('vigencias mínimas para el rendimiento: 10 minutos disponible y 2 minutos negativa', () => {
    expect(AVAILABLE_TTL_MS).toBe(10 * 60_000);
    expect(NEGATIVE_TTL_MS).toBe(2 * 60_000);
    expect(NEGATIVE_TTL_MS).toBeLessThan(AVAILABLE_TTL_MS);
  });

  it.each<Resolution>([
    { kind: 'unavailable', reason: 'not-found' },
    { kind: 'ambiguous', reasons: ['duration-mismatch'] },
  ])('los veredictos negativos duran menos (%o)', async (negative) => {
    const time = clock();
    const { resolver, calls } = scripted([negative]);
    const cache = createCachedResolver({ resolver, now: time.now });
    await cache.resolve('k', QUERY);
    time.advance(NEGATIVE_TTL_MS - 1);
    await cache.resolve('k', QUERY);
    expect(calls()).toBe(1);
    time.advance(1);
    await cache.resolve('k', QUERY);
    expect(calls()).toBe(2);
  });

  it('borra lo vencido al consultar, aunque sea de otra clave', async () => {
    const time = clock();
    const { resolver } = scripted([AVAILABLE]);
    const cache = createCachedResolver({ resolver, now: time.now });
    await cache.resolve('a', QUERY);
    await cache.resolve('b', QUERY);
    expect(cache.size()).toBe(2);
    time.advance(AVAILABLE_TTL_MS);
    expect(cache.size()).toBe(0);
  });

  it('respeta el máximo de entradas descartando la más antigua', async () => {
    const { resolver, calls } = scripted([AVAILABLE]);
    const cache = createCachedResolver({ resolver, maxEntries: 2 });
    await cache.resolve('a', QUERY);
    await cache.resolve('b', QUERY);
    await cache.resolve('c', QUERY);
    expect(cache.size()).toBe(2);
    await cache.resolve('b', QUERY);
    await cache.resolve('c', QUERY);
    expect(calls()).toBe(3);
    await cache.resolve('a', QUERY);
    expect(calls()).toBe(4);
  });

  it.each<Resolution>([
    { kind: 'error', error: 'timeout' },
    { kind: 'error', error: 'auth' },
    { kind: 'error', error: 'outage' },
  ])('no guarda fallas técnicas (%o)', async (failure) => {
    const { resolver, calls } = scripted([failure, AVAILABLE]);
    const cache = createCachedResolver({ resolver });
    expect(await cache.resolve('k', QUERY)).toEqual(failure);
    expect(cache.size()).toBe(0);
    expect(await cache.resolve('k', QUERY)).toEqual(AVAILABLE);
    expect(calls()).toBe(2);
  });

  it('un 429 bloquea todas las claves hasta Retry-After, sin llamar al proveedor', async () => {
    const time = clock();
    const { resolver, calls } = scripted([
      { kind: 'error', error: 'rate-limited', retryAfterMs: 30_000 },
      AVAILABLE,
    ]);
    const cache = createCachedResolver({ resolver, now: time.now });
    await cache.resolve('a', QUERY);
    time.advance(10_000);
    expect(await cache.resolve('b', QUERY)).toEqual({
      kind: 'error',
      error: 'rate-limited',
      retryAfterMs: 20_000,
    });
    expect(calls()).toBe(1);
    expect(cache.size()).toBe(0);
    time.advance(20_000);
    expect(await cache.resolve('b', QUERY)).toEqual(AVAILABLE);
    expect(calls()).toBe(2);
  });

  it('un 429 sin Retry-After bloquea un minuto', async () => {
    const time = clock();
    const { resolver, calls } = scripted([{ kind: 'error', error: 'rate-limited' }, AVAILABLE]);
    const cache = createCachedResolver({ resolver, now: time.now });
    await cache.resolve('a', QUERY);
    time.advance(59_999);
    expect((await cache.resolve('a', QUERY)).kind).toBe('error');
    time.advance(1);
    expect(await cache.resolve('a', QUERY)).toEqual(AVAILABLE);
    expect(calls()).toBe(2);
  });

  it('lo ya guardado se sigue sirviendo durante el bloqueo', async () => {
    const { resolver } = scripted([AVAILABLE, { kind: 'error', error: 'rate-limited' }]);
    const cache = createCachedResolver({ resolver });
    await cache.resolve('a', QUERY);
    await cache.resolve('b', QUERY);
    expect(await cache.resolve('a', QUERY)).toEqual(AVAILABLE);
  });

  it('single-flight: pedidos simultáneos de la misma clave hacen una sola resolución', async () => {
    const { resolver, calls } = scripted([AVAILABLE]);
    const cache = createCachedResolver({ resolver });
    const results = await Promise.all([1, 2, 3].map(() => cache.resolve('k', QUERY)));
    expect(results).toEqual([AVAILABLE, AVAILABLE, AVAILABLE]);
    expect(calls()).toBe(1);
  });

  it('single-flight también para fallas, y libera la clave al terminar', async () => {
    const failure: Resolution = { kind: 'error', error: 'outage' };
    const { resolver, calls } = scripted([failure, AVAILABLE]);
    const cache = createCachedResolver({ resolver });
    expect(await Promise.all([cache.resolve('k', QUERY), cache.resolve('k', QUERY)])).toEqual([
      failure,
      failure,
    ]);
    expect(calls()).toBe(1);
    expect(await cache.resolve('k', QUERY)).toEqual(AVAILABLE);
  });

  it('una excepción del resolvedor se propaga y no queda en vuelo', async () => {
    const { resolver, calls } = scripted([new Error('bug'), AVAILABLE]);
    const cache = createCachedResolver({ resolver });
    await expect(cache.resolve('k', QUERY)).rejects.toThrow('bug');
    expect(await cache.resolve('k', QUERY)).toEqual(AVAILABLE);
    expect(calls()).toBe(2);
  });

  it('limita las solicitudes por minuto y por instancia', async () => {
    const time = clock();
    const { resolver } = scripted([AVAILABLE], 2);
    const cache = createCachedResolver({ resolver, now: time.now, maxRequestsPerMinute: 5 });
    expect(await cache.resolve('a', QUERY)).toEqual(AVAILABLE);
    expect(await cache.resolve('b', QUERY)).toEqual(AVAILABLE);
    // La tercera resolución necesita la sexta solicitud del minuto.
    expect(await cache.resolve('c', QUERY)).toEqual({ kind: 'error', error: 'rate-limited' });
    expect(cache.size()).toBe(2);
    time.advance(60_000);
    expect(await cache.resolve('c', QUERY)).toEqual(AVAILABLE);
  });

  it('el límite por minuto no bloquea lo ya cacheado', async () => {
    const { resolver } = scripted([AVAILABLE], 1);
    const cache = createCachedResolver({ resolver, maxRequestsPerMinute: 1 });
    await cache.resolve('a', QUERY);
    expect((await cache.resolve('b', QUERY)).kind).toBe('error');
    expect(await cache.resolve('a', QUERY)).toEqual(AVAILABLE);
  });
});

describe('caché con el resolvedor real y Client Credentials', () => {
  it('el límite por minuto alcanzado al pedir el token es rate-limited, no auth', async () => {
    const { createSpotifyPlaybackResolver } =
      await import('../../src/links/spotify-link-provider.ts');
    const { createClientCredentialsProvider } = await import('../../src/spotify/auth.ts');
    const requests: string[] = [];
    const fetch = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      return url.pathname.endsWith('/token')
        ? new Response(JSON.stringify({ access_token: 'synthetic', expires_in: 3600 }))
        : new Response(JSON.stringify({ tracks: { items: [] } }));
    };
    const policy = {
      timeoutMs: 1000,
      maxRetries: 0,
      baseDelayMs: 0,
      maxDelayMs: 0,
      maxRetryAfterMs: 0,
    };
    const resolver = createSpotifyPlaybackResolver({
      tokens: createClientCredentialsProvider({
        clientId: 'id',
        clientSecret: 'secret',
        policy,
        http: { fetch },
      }),
      policy,
      http: { fetch },
    });
    const cache = createCachedResolver({ resolver, maxRequestsPerMinute: 0 });
    expect(await cache.resolve('k', QUERY)).toEqual({ kind: 'error', error: 'rate-limited' });
    expect(requests).toEqual([]);
  });
});

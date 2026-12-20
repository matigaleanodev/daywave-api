import { describe, expect, it } from 'vitest';
import type { PlaybackQuery, Resolution } from '../../src/links/playback.ts';
import { createSpotifyPlaybackResolver } from '../../src/links/spotify-link-provider.ts';
import { HttpError } from '../../src/shared/resilient-fetch.ts';
import { SpotifyAuthError, SpotifyRequestBudgetExhaustedError } from '../../src/spotify/errors.ts';

// Respuestas sintéticas: nunca contenido real de Spotify.
const id = (n: number) => `${'x'.repeat(21)}${n}`;
const track = (n: number, extra: Record<string, unknown> = {}) => ({
  id: id(n),
  name: 'Faro Azul',
  duration_ms: 200_000,
  is_playable: true,
  external_ids: { isrc: 'XX0000000001' },
  artists: [{ name: 'Los Inventados' }],
  album: { name: 'Primer Disco', album_type: 'album', release_date: '1991-05-01' },
  ...extra,
});
const QUERY: PlaybackQuery = {
  title: 'Faro Azul',
  artist: 'Los Inventados',
  album: 'Primer Disco',
  isrcs: ['XX0000000001'],
  durationMs: 201_000,
};
const NO_RETRY = {
  timeoutMs: 1000,
  maxRetries: 0,
  baseDelayMs: 0,
  maxDelayMs: 0,
  maxRetryAfterMs: 0,
};

type Answer = (q: string) => Response | Promise<Response> | unknown[];

function resolver(answer: Answer, getAccessToken: () => Promise<string> = async () => 'token') {
  const queries: string[] = [];
  const playback = createSpotifyPlaybackResolver({
    tokens: { getAccessToken },
    policy: NO_RETRY,
    http: {
      fetch: async (input) => {
        const q = new URL(String(input)).searchParams.get('q')!;
        queries.push(q);
        const result = await answer(q);
        return result instanceof Response
          ? result
          : new Response(JSON.stringify({ tracks: { items: result } }), { status: 200 });
      },
    },
  });
  return { playback, queries };
}

/** Nada de lo que respondió el proveedor sale del resolvedor, salvo el ID de una disponible. */
function expectNoProviderData(resolution: Resolution) {
  const keys = Object.keys(resolution).sort();
  const allowed: Record<Resolution['kind'], string[]> = {
    available: ['kind', 'trackId'],
    unavailable: ['kind', 'reason'],
    ambiguous: ['kind', 'reasons'],
    error: ['error', 'kind', 'retryAfterMs'],
  };
  expect(allowed[resolution.kind]).toEqual(expect.arrayContaining(keys));
  const text = JSON.stringify(resolution);
  for (const leak of ['http', 'spotify', 'Primer Disco', 'Live', 'Otra Banda', 'Remaster']) {
    expect(text).not.toContain(leak);
  }
}

describe('resolución bajo demanda', () => {
  it('disponible por ISRC: una sola búsqueda y solo el ID en memoria', async () => {
    const { playback, queries } = resolver(() => [track(1)]);
    const result = await playback.resolve(QUERY);
    expect(result).toEqual({ kind: 'available', trackId: id(1) });
    expect(queries).toEqual(['isrc:XX0000000001']);
    expectNoProviderData(result);
  });

  it('disponible por búsqueda de título e intérprete cuando el ISRC no aparece', async () => {
    const { playback, queries } = resolver((q) => (q.startsWith('isrc:') ? [] : [track(2)]));
    expect(await playback.resolve(QUERY)).toEqual({ kind: 'available', trackId: id(2) });
    expect(queries).toEqual(['isrc:XX0000000001', 'track:"Faro Azul" artist:"Los Inventados"']);
  });

  it('sin ISRC propios va directo a la búsqueda y limpia comillas', async () => {
    const { playback, queries } = resolver((q) => (q.includes('artist:') ? [] : [track(3)]));
    const result = await playback.resolve({ ...QUERY, title: 'Faro "Azul"', isrcs: [] });
    expect(result).toMatchObject({ kind: 'available', trackId: id(3) });
    expect(queries).toEqual([
      'track:"Faro Azul" artist:"Los Inventados"',
      'Faro Azul Los Inventados',
    ]);
  });

  it('prefiere el álbum buscado a un recopilatorio', async () => {
    const { playback } = resolver(() => [
      track(1, { album: { name: 'Éxitos', album_type: 'compilation', release_date: '1980' } }),
      track(2),
    ]);
    expect(await playback.resolve(QUERY)).toEqual({ kind: 'available', trackId: id(2) });
  });

  it.each([
    ['otra duración', { duration_ms: 260_000 }, ['duration-mismatch']],
    ['otra versión', { name: 'Faro Azul (Live)' }, ['other-version']],
    ['sin duración', { duration_ms: undefined }, ['duration-unknown']],
  ] as const)('acepta una objeción tolerada por Mati: %s', async (_label, extra, tolerate) => {
    const { playback } = resolver(() => [track(1, extra)]);
    expect(await playback.resolve({ ...QUERY, tolerate })).toEqual({
      kind: 'available',
      trackId: id(1),
    });
  });

  it('la tolerancia no alcanza a otra objeción', async () => {
    const { playback } = resolver(() => [track(1, { name: 'Faro Azul (Live)', duration_ms: 1 })]);
    const result = await playback.resolve({ ...QUERY, tolerate: ['other-version'] });
    expect(result).toEqual({ kind: 'ambiguous', reasons: ['duration-mismatch'] });
    expectNoProviderData(result);
  });
});

describe('sin coincidencia', () => {
  it('no disponible (not-found) si no hay pistas del intérprete', async () => {
    const { playback, queries } = resolver(() => [track(1, { artists: [{ name: 'Otra Banda' }] })]);
    const result = await playback.resolve(QUERY);
    expect(result).toEqual({ kind: 'unavailable', reason: 'not-found' });
    expect(queries).toHaveLength(3);
    expectNoProviderData(result);
  });

  it('no disponible (not-found) sin resultados', async () => {
    const { playback } = resolver(() => []);
    expect(await playback.resolve(QUERY)).toEqual({ kind: 'unavailable', reason: 'not-found' });
  });

  it('no disponible (not-playable) si la grabación existe pero no se puede reproducir', async () => {
    const { playback } = resolver(() => [track(1, { is_playable: false })]);
    const result = await playback.resolve(QUERY);
    expect(result).toEqual({ kind: 'unavailable', reason: 'not-playable' });
    expectNoProviderData(result);
  });

  it('not-playable aunque tenga objeciones toleradas', async () => {
    const { playback } = resolver(() => [track(1, { is_playable: false, duration_ms: 1 })]);
    expect(await playback.resolve({ ...QUERY, tolerate: ['duration-mismatch'] })).toEqual({
      kind: 'unavailable',
      reason: 'not-playable',
    });
  });

  it.each([
    ['otra versión', { name: 'Faro Azul (Live)' }, 'other-version'],
    ['álbum en vivo', { album: { name: 'Live in Town' } }, 'other-version'],
    ['otra duración', { duration_ms: 260_000 }, 'duration-mismatch'],
    ['otro título', { name: 'Otra Canción' }, 'title-mismatch'],
  ])('ambigua: %s', async (_label, extra, reason) => {
    const { playback } = resolver(() => [track(1, extra)]);
    const result = await playback.resolve(QUERY);
    expect(result).toEqual({ kind: 'ambiguous', reasons: [reason] });
    expectNoProviderData(result);
  });

  it('ambigua con la pista del intérprete más cercana', async () => {
    const { playback } = resolver(() => [
      track(1, { name: 'Otra Canción - Live', duration_ms: 1 }),
      track(2, { duration_ms: 1 }),
    ]);
    expect(await playback.resolve(QUERY)).toEqual({
      kind: 'ambiguous',
      reasons: ['duration-mismatch'],
    });
  });
});

describe('fallas técnicas', () => {
  const status = (code: number, body = '', headers: Record<string, string> = {}) =>
    new Response(body, { status: code, headers });

  it('timeout', async () => {
    const { playback } = resolver(() => {
      const error = new Error('timed out');
      error.name = 'TimeoutError';
      throw error;
    });
    expect(await playback.resolve(QUERY)).toEqual({ kind: 'error', error: 'timeout' });
  });

  it('429 con Retry-After: rate-limited con la espera', async () => {
    const { playback, queries } = resolver(() => status(429, '', { 'retry-after': '30' }));
    expect(await playback.resolve(QUERY)).toEqual({
      kind: 'error',
      error: 'rate-limited',
      retryAfterMs: 30_000,
    });
    // No sigue buscando tras el límite.
    expect(queries).toHaveLength(1);
  });

  it('429 sin Retry-After: rate-limited sin espera', async () => {
    const { playback } = resolver(() => status(429));
    expect(await playback.resolve(QUERY)).toEqual({ kind: 'error', error: 'rate-limited' });
  });

  it('cuota agotada: rate-limited', async () => {
    const { playback } = resolver(() =>
      status(429, JSON.stringify({ reason: 'QUOTA_EXCEEDED' }), { 'retry-after': '5' }),
    );
    expect(await playback.resolve(QUERY)).toEqual({
      kind: 'error',
      error: 'rate-limited',
      retryAfterMs: 5_000,
    });
  });

  it.each([401, 403])('HTTP %i: auth', async (code) => {
    const { playback } = resolver(() => status(code, '{"error":"secret detail"}'));
    const result = await playback.resolve(QUERY);
    expect(result).toEqual({ kind: 'error', error: 'auth' });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('credenciales rechazadas al pedir el token: auth', async () => {
    const { playback, queries } = resolver(
      () => [],
      () => Promise.reject(new SpotifyAuthError('invalid_client', 'rejected')),
    );
    expect(await playback.resolve(QUERY)).toEqual({ kind: 'error', error: 'auth' });
    expect(queries).toEqual([]);
  });

  it('endpoint de tokens caído: outage; con timeout: timeout', async () => {
    const down = resolver(
      () => [],
      () =>
        Promise.reject(
          new SpotifyAuthError(
            'unavailable',
            'down',
            new HttpError('server-error', 'token', { status: 503 }),
          ),
        ),
    );
    expect(await down.playback.resolve(QUERY)).toEqual({ kind: 'error', error: 'outage' });
    const slow = resolver(
      () => [],
      () =>
        Promise.reject(
          new SpotifyAuthError('unavailable', 'slow', new HttpError('timeout', 'token')),
        ),
    );
    expect(await slow.playback.resolve(QUERY)).toEqual({ kind: 'error', error: 'timeout' });
  });

  it.each([
    ['5xx', () => status(502)],
    ['red', () => Promise.reject(new TypeError('fetch failed'))],
    ['JSON inválido', () => status(200, '<html>')],
  ])('%s: outage', async (_label, answer) => {
    const { playback } = resolver(answer as Answer);
    expect(await playback.resolve(QUERY)).toEqual({ kind: 'error', error: 'outage' });
  });

  it('una falla tras resultados parciales no concluye nada', async () => {
    const { playback } = resolver((q) =>
      q.startsWith('isrc:') ? [track(1, { duration_ms: 1 })] : status(500),
    );
    expect(await playback.resolve(QUERY)).toEqual({ kind: 'error', error: 'outage' });
  });

  it('el corte por presupuesto se propaga sin clasificarse', async () => {
    const { playback, queries } = resolver(() => [track(1)]);
    await expect(
      playback.resolve(QUERY, {
        beforeRequest: () => {
          throw new SpotifyRequestBudgetExhaustedError();
        },
      }),
    ).rejects.toBeInstanceOf(SpotifyRequestBudgetExhaustedError);
    expect(queries).toEqual([]);
  });

  it('un error de programación no se disfraza de falla del proveedor', async () => {
    const { playback } = resolver(() => {
      throw new RangeError('bug');
    });
    // Sin forma de HttpError, `fetch` que lanza otra cosa es red (outage) para requestJson.
    expect(await playback.resolve(QUERY)).toEqual({ kind: 'error', error: 'outage' });
    const broken = resolver(
      () => [],
      () => Promise.reject(new RangeError('bug')),
    );
    await expect(broken.playback.resolve(QUERY)).rejects.toBeInstanceOf(RangeError);
  });
});

describe('consultas rechazadas por Spotify', () => {
  it('un 400 en una consulta pasa a la siguiente en lugar de informar una caída', async () => {
    const { playback, queries } = resolver((q) =>
      q.startsWith('isrc:') ? new Response('{}', { status: 400 }) : [track(1)],
    );
    expect(await playback.resolve(QUERY)).toEqual({ kind: 'available', trackId: id(1) });
    expect(queries).toHaveLength(2);
  });

  it('si Spotify rechaza todas las consultas, queda ambigua: ni caída ni indisponible', async () => {
    const { playback } = resolver(() => new Response('{}', { status: 400 }));
    const result = await playback.resolve(QUERY);
    expect(result).toEqual({ kind: 'ambiguous', reasons: ['provider-error'] });
    expectNoProviderData(result);
  });
});

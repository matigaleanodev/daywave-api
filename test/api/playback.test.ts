import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from 'aws-lambda';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiHandler } from '../../src/api/app.ts';
import type { ErrorResponse, PlaybackResponse } from '../../src/api/contracts.ts';
import type { ExtraProjection, ExtraSource } from '../../src/api/extras.ts';
import {
  createPlaybackSource,
  ownLinkOf,
  type PlaybackSource,
  type PlaybackTarget,
} from '../../src/api/playback.ts';
import {
  lazyCachedResolver,
  PLAYBACK_DEADLINE_MS,
  withDeadline,
} from '../../src/api/playback-source.ts';
import { InMemoryCatalogRepository } from '../../src/catalog/in-memory-repository.ts';
import type { Artist, Sourced, Work } from '../../src/catalog/types.ts';
import type { ParameterStore } from '../../src/config/parameters.ts';
import type {
  PlaybackQuery,
  PlaybackResolver,
  Resolution,
  ResolveScope,
} from '../../src/links/playback.ts';
import { createCachedResolver, type CachedResolver } from '../../src/links/resolution-cache.ts';
import type { TrackRepository } from '../../src/tracks/repository.ts';
import { InMemoryTrackRepository } from '../../src/tracks/in-memory-repository.ts';
import type { DailyTrack } from '../../src/tracks/types.ts';
import { DESCRIPTION } from '../support/music.ts';

// Datos inventados: ningún ID, URL ni respuesta real de Spotify.
const TRACK_ID = `${'x'.repeat(21)}1`;
const NOW = new Date('2027-01-10T12:00:00Z');
const context = { getRemainingTimeInMillis: () => 30_000 } as unknown as Context;
const AVAILABLE: Resolution = { kind: 'available', trackId: TRACK_ID };

const track = (date: string, extra: Partial<DailyTrack> = {}): DailyTrack => ({
  date,
  title: `Track ${date}`,
  artist: 'Artist',
  album: 'Album',
  releaseYear: 1999,
  selectionCriterion: 'test',
  description: DESCRIPTION,
  createdAt: '2026-12-01T00:00:00.000Z',
  workId: 'wrk_1',
  recordingId: 'rec_1',
  ...extra,
});

const extra = (overrides: Partial<ExtraProjection> = {}): ExtraProjection => ({
  date: '2027-01-10',
  id: 'ext_aaaaaaaaaaaa',
  publishAt: '2027-01-10T11:00:00.000Z',
  title: 'Tema extra',
  artist: 'Artista',
  album: 'Álbum',
  releaseYear: 1991,
  description: DESCRIPTION,
  descriptionEn: 'An extra note written by hand for the English edition of Daywave today.',
  workId: 'wrk_2',
  recordingId: 'rec_2',
  ...overrides,
});

const extras = (items: ExtraProjection[]): ExtraSource => ({
  list: () => Promise.resolve(items),
  get: (date, id) =>
    Promise.resolve(items.find((item) => item.date === date && item.id === id) ?? null),
});

/** Fuente simulada: registra los pedidos y responde lo indicado. */
function fakePlayback(answer: Resolution | null = AVAILABLE) {
  const targets: PlaybackTarget[] = [];
  const source: PlaybackSource = {
    resolve: (target) => {
      targets.push(target);
      return Promise.resolve(answer);
    },
  };
  return { source, targets };
}

function event(path: string, query?: Record<string, string>): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    rawPath: path,
    queryStringParameters: query,
    requestContext: { requestId: 'req-1', http: { method: 'GET', path } },
  } as unknown as APIGatewayProxyEventV2;
}

async function call(
  path: string,
  {
    repository = new InMemoryTrackRepository([track('2027-01-10')]),
    playback,
    extraSource,
    query,
    now = NOW,
  }: {
    repository?: TrackRepository;
    playback?: PlaybackSource;
    extraSource?: ExtraSource;
    query?: Record<string, string>;
    now?: Date;
  } = {},
) {
  const handler = createApiHandler({
    repository,
    now: () => now,
    ...(playback && { playback }),
    ...(extraSource && { extras: extraSource }),
  });
  const response = (await handler(
    event(path, query),
    context,
  )) as APIGatewayProxyStructuredResultV2;
  return {
    status: response.statusCode as number,
    headers: response.headers as Record<string, string>,
    body: JSON.parse(response.body as string) as unknown,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('GET /api/tracks/{date}/spotify', () => {
  it('resuelve en el momento y responde sin caché compartida ni del navegador', async () => {
    const { source, targets } = fakePlayback();
    const response = await call('/api/tracks/2027-01-10/spotify', { playback: source });
    expect(response.status).toBe(200);
    expect(response.body).toStrictEqual<PlaybackResponse>({
      data: { spotifyTrackId: TRACK_ID, spotifyUrl: `https://open.spotify.com/track/${TRACK_ID}` },
    });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(targets).toEqual([{ workId: 'wrk_1', recordingId: 'rec_1' }]);
  });

  it('el detalle de la canción no incluye datos de Spotify ni identificadores internos', async () => {
    const { source, targets } = fakePlayback();
    const response = await call('/api/tracks/2027-01-10', { playback: source });
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.body)).not.toMatch(/spotify|cover|wrk_1|rec_1/i);
    expect(targets).toEqual([]);
  });

  it('fechas futuras en la zona del visitante: 404 sin leer la tabla ni resolver', async () => {
    const getByDate = vi.fn();
    const { source, targets } = fakePlayback();
    const repository = { getByDate, list: vi.fn() } as unknown as TrackRepository;
    const response = await call('/api/tracks/2027-01-11/spotify', { repository, playback: source });
    expect(response.status).toBe(404);
    expect((response.body as ErrorResponse).error.code).toBe('TRACK_NOT_FOUND');
    expect(getByDate).not.toHaveBeenCalled();
    expect(targets).toEqual([]);
  });

  it('previas al lanzamiento: 404 sin leer la tabla', async () => {
    const getByDate = vi.fn();
    const repository = { getByDate, list: vi.fn() } as unknown as TrackRepository;
    const response = await call('/api/tracks/2026-12-31/spotify', {
      repository,
      playback: fakePlayback().source,
    });
    expect(response.status).toBe(404);
    expect(getByDate).not.toHaveBeenCalled();
  });

  it('respeta `timezone`: mañana en UTC ya puede ser hoy en UTC+14', async () => {
    const repository = new InMemoryTrackRepository([track('2027-01-11')]);
    const playback = fakePlayback().source;
    expect((await call('/api/tracks/2027-01-11/spotify', { repository, playback })).status).toBe(
      404,
    );
    const kiritimati = await call('/api/tracks/2027-01-11/spotify', {
      repository,
      playback,
      query: { timezone: 'Pacific/Kiritimati' },
    });
    expect(kiritimati.status).toBe(200);
  });

  it('valida fecha y zona horaria como el detalle', async () => {
    const playback = fakePlayback().source;
    const invalid = await call('/api/tracks/2027-02-30/spotify', { playback });
    expect(invalid.status).toBe(400);
    expect((invalid.body as ErrorResponse).error.code).toBe('INVALID_DATE');
    const zone = await call('/api/tracks/2027-01-10/spotify', {
      playback,
      query: { timezone: 'Mars/Base' },
    });
    expect((zone.body as ErrorResponse).error.code).toBe('INVALID_QUERY_PARAMETER');
  });

  it('una canción incompleta o inexistente da el mismo 404 sin resolver', async () => {
    const { source, targets } = fakePlayback();
    const repository = new InMemoryTrackRepository([track('2027-01-10', { description: 'x' })]);
    expect(
      (await call('/api/tracks/2027-01-10/spotify', { repository, playback: source })).status,
    ).toBe(404);
    expect(
      (await call('/api/tracks/2027-01-09/spotify', { repository, playback: source })).status,
    ).toBe(404);
    expect(targets).toEqual([]);
  });

  it.each<[string, Resolution | null]>([
    ['no disponible', { kind: 'unavailable', reason: 'not-found' }],
    ['no reproducible', { kind: 'unavailable', reason: 'not-playable' }],
    ['ambigua', { kind: 'ambiguous', reasons: ['duration-mismatch'] }],
    ['timeout', { kind: 'error', error: 'timeout' }],
    ['límite', { kind: 'error', error: 'rate-limited', retryAfterMs: 1000 }],
    ['credenciales', { kind: 'error', error: 'auth' }],
    ['caída', { kind: 'error', error: 'outage' }],
    ['sin datos propios', null],
  ])('%s: 503 genérico y solo el veredicto en el log', async (_label, answer) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const response = await call('/api/tracks/2027-01-10/spotify', {
      playback: fakePlayback(answer).source,
    });
    expect(response.status).toBe(503);
    expect(response.body).toEqual<ErrorResponse>({
      error: {
        code: 'PLAYBACK_UNAVAILABLE',
        message: 'Playback is temporarily unavailable',
        requestId: 'req-1',
      },
    });
    const logged = warn.mock.calls.map((args) => String(args[0])).join('\n');
    expect(logged).toContain('playback-unavailable');
    expect(logged).not.toMatch(/2027-01-10|wrk_|rec_|duration|retry/);
  });

  it('falla de lectura (tabla o catálogo): 503 genérico, sin el mensaje del error en el log', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing: PlaybackSource = {
      resolve: () => Promise.reject(new Error('DynamoDB: tabla-secreta wrk_1')),
    };
    const repository = {
      getByDate: () => Promise.reject(new Error('DynamoDB: tabla-secreta')),
    } as unknown as TrackRepository;
    for (const response of [
      await call('/api/tracks/2027-01-10/spotify', { playback: failing }),
      await call('/api/tracks/2027-01-10/spotify', { repository, playback: fakePlayback().source }),
    ]) {
      expect(response.status).toBe(503);
      expect(response.body).toEqual<ErrorResponse>({
        error: {
          code: 'PLAYBACK_UNAVAILABLE',
          message: 'Playback is temporarily unavailable',
          requestId: 'req-1',
        },
      });
    }
    const logged = error.mock.calls.map((args) => String(args[0])).join('\n');
    expect(logged).toContain('playback-failed');
    expect(logged).not.toMatch(/tabla-secreta|wrk_|2027-01-10/);
  });

  it('el detalle sigue respondiendo 500 ante la misma falla de lectura', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const repository = {
      getByDate: () => Promise.reject(new Error('DynamoDB')),
    } as unknown as TrackRepository;
    const response = await call('/api/tracks/2027-01-10', { repository });
    expect(response.status).toBe(500);
    expect((response.body as ErrorResponse).error.code).toBe('INTERNAL_ERROR');
  });

  it('sin fuente de reproducción configurada: 503', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const response = await call('/api/tracks/2027-01-10/spotify');
    expect(response.status).toBe(503);
    expect((response.body as ErrorResponse).error.code).toBe('PLAYBACK_UNAVAILABLE');
  });
});

describe('GET /api/extras/{date}/{id}/spotify', () => {
  const path = '/api/extras/2027-01-10/ext_aaaaaaaaaaaa/spotify';

  it('resuelve una extraordinaria visible con su obra y grabación', async () => {
    const { source, targets } = fakePlayback();
    const response = await call(path, { playback: source, extraSource: extras([extra()]) });
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect((response.body as PlaybackResponse).data.spotifyTrackId).toBe(TRACK_ID);
    expect(targets).toEqual([{ workId: 'wrk_2', recordingId: 'rec_2' }]);
  });

  it('antes de su `publishAt`: 404 sin resolver', async () => {
    const { source, targets } = fakePlayback();
    const response = await call(path, {
      playback: source,
      extraSource: extras([extra({ publishAt: '2027-01-10T13:00:00.000Z' })]),
    });
    expect(response.status).toBe(404);
    expect((response.body as ErrorResponse).error.code).toBe('EXTRA_NOT_FOUND');
    expect(targets).toEqual([]);
  });

  it('identificador inválido: 400', async () => {
    const response = await call('/api/extras/2027-01-10/otro/spotify', {
      playback: fakePlayback().source,
      extraSource: extras([extra()]),
    });
    expect((response.body as ErrorResponse).error.code).toBe('INVALID_EXTRA_ID');
  });

  it('falla de lectura de la extraordinaria: 503 genérico; su detalle, 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing: ExtraSource = {
      list: () => Promise.reject(new Error('DynamoDB')),
      get: () => Promise.reject(new Error('DynamoDB')),
    };
    const playback = await call(path, { playback: fakePlayback().source, extraSource: failing });
    expect(playback.status).toBe(503);
    expect((playback.body as ErrorResponse).error.code).toBe('PLAYBACK_UNAVAILABLE');
    const detail = await call('/api/extras/2027-01-10/ext_aaaaaaaaaaaa', { extraSource: failing });
    expect(detail.status).toBe(500);
  });

  it('una extraordinaria heredada sin grabación propia: 503', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const playback = createPlaybackSource({
      catalog: new InMemoryCatalogRepository(),
      readLink: () => Promise.resolve({}),
      resolver: () => Promise.reject(new Error('no debería resolver')),
    });
    const legacy = extra();
    delete legacy.workId;
    delete legacy.recordingId;
    const response = await call(path, { playback, extraSource: extras([legacy]) });
    expect(response.status).toBe(503);
  });
});

// Catálogo sintético mínimo.
const sourced = <T>(value: T): Sourced<T> => ({
  value,
  source: 'editorial',
  retrievedAt: '2026-12-01T00:00:00.000Z',
  confidence: 'high',
});
const ARTIST: Artist = { id: 'art_1', name: sourced('Los Inventados'), relations: [], version: 1 };
const WORK: Work = {
  id: 'wrk_1',
  title: sourced('Faro Azul'),
  artistIds: ['art_1'],
  credit: sourced('Los Inventados'),
  identity: 'linked',
  recordings: [
    {
      id: 'rec_1',
      artistId: 'art_1',
      credit: 'Los Inventados',
      title: 'Faro Azul',
      type: 'studio',
      isrcs: ['XX0000000001'],
      album: sourced('Primer Disco'),
      year: sourced(1991),
      durationMs: 201_000,
    },
  ],
  preferredRecordingId: 'rec_1',
  genreSignals: [],
  genre: sourced('accepted'),
  recognition: {},
  verification: 'verified',
  confidence: 'high',
  cases: [],
  log: [],
  version: 1,
};

function recordingCache(answer: Resolution = AVAILABLE) {
  const calls: { key: string; query: PlaybackQuery }[] = [];
  const cache: CachedResolver = {
    resolve: (key, query) => {
      calls.push({ key, query });
      return Promise.resolve(answer);
    },
    size: () => 0,
  };
  return { cache, calls };
}

describe('fuente de reproducción', () => {
  const catalog = () =>
    new InMemoryCatalogRepository({ works: [WORK], artists: [ARTIST], xrefs: {} });

  it('arma la consulta con datos propios y las objeciones aceptadas del LINK', async () => {
    const { cache, calls } = recordingCache();
    const links: string[] = [];
    const source = createPlaybackSource({
      catalog: catalog(),
      readLink: (recordingId) => {
        links.push(recordingId);
        return Promise.resolve({ tolerate: ['duration-mismatch'] });
      },
      resolver: () => Promise.resolve(cache),
    });
    expect(await source.resolve({ workId: 'wrk_1', recordingId: 'rec_1' })).toEqual(AVAILABLE);
    expect(links).toEqual(['rec_1']);
    expect(calls).toEqual([
      {
        key: 'rec_1|duration-mismatch',
        query: {
          title: 'Faro Azul',
          artist: 'Los Inventados',
          altArtists: [],
          altTitles: [],
          album: 'Primer Disco',
          isrcs: ['XX0000000001'],
          durationMs: 201_000,
          tolerate: ['duration-mismatch'],
        },
      },
    ]);
  });

  it.each<[string, PlaybackTarget, boolean]>([
    ['sin grabación (ítem heredado)', { workId: 'wrk_1' }, true],
    ['sin obra', { recordingId: 'rec_1' }, true],
    ['obra inexistente', { workId: 'wrk_9', recordingId: 'rec_1' }, true],
    ['grabación ajena a la obra', { workId: 'wrk_1', recordingId: 'rec_9' }, true],
    ['sin LINK propio', { workId: 'wrk_1', recordingId: 'rec_1' }, false],
  ])('%s: null sin consultar al proveedor', async (_label, target, hasLink) => {
    const { cache, calls } = recordingCache();
    const source = createPlaybackSource({
      catalog: catalog(),
      readLink: () => Promise.resolve(hasLink ? {} : null),
      resolver: () => Promise.resolve(cache),
    });
    expect(await source.resolve(target)).toBeNull();
    expect(calls).toEqual([]);
  });

  it('sin credenciales: null', async () => {
    const source = createPlaybackSource({
      catalog: catalog(),
      readLink: () => Promise.resolve({}),
      resolver: () => Promise.resolve(null),
    });
    expect(await source.resolve({ workId: 'wrk_1', recordingId: 'rec_1' })).toBeNull();
  });

  it('del LINK heredado solo toma `tolerate`: nunca su ID ni su URL', () => {
    const legacy = {
      trackId: TRACK_ID,
      url: `https://open.spotify.com/track/${TRACK_ID}`,
      availability: { trackId: TRACK_ID },
      linkedAt: '2026-12-01T00:00:00.000Z',
      tolerate: ['other-version', 'artist-mismatch', 'not-playable', 42],
    };
    expect(ownLinkOf(legacy)).toEqual({ tolerate: ['other-version'] });
    expect(ownLinkOf({ trackId: TRACK_ID })).toEqual({});
    expect(ownLinkOf(undefined)).toBeNull();
    expect(ownLinkOf('x')).toBeNull();
  });
});

describe('credenciales perezosas', () => {
  const store = (values: Record<string, string>, fail = false) => {
    const reads: string[][] = [];
    const parameters: ParameterStore = {
      getMany: (names) => {
        reads.push([...names]);
        if (fail) return Promise.reject(new Error(`AccessDenied ${Object.values(values).join()}`));
        return Promise.resolve(
          new Map(names.flatMap((name) => (values[name] ? [[name, values[name]]] : []))),
        );
      },
      put: () => Promise.reject(new Error('read only')),
    };
    return { parameters, reads };
  };
  const CREDENTIALS = {
    '/p/spotify/client-id': 'synthetic-id',
    '/p/spotify/client-secret': 'synthetic-secret',
  };

  it('lee Parameter Store en el primer pedido y una sola vez', async () => {
    const { parameters, reads } = store(CREDENTIALS);
    const factory = vi.fn(() => parameters);
    const resolver = lazyCachedResolver({ SSM_PARAMETER_PREFIX: '/p' }, factory);
    expect(factory).not.toHaveBeenCalled();
    const [first, second] = await Promise.all([resolver(), resolver()]);
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(await resolver()).toBe(first);
    expect(reads).toEqual([['/p/spotify/client-id', '/p/spotify/client-secret']]);
  });

  it('sin prefijo: null sin leer nada', async () => {
    const factory = vi.fn();
    expect(await lazyCachedResolver({}, factory)()).toBeNull();
    expect(factory).not.toHaveBeenCalled();
  });

  it('sin credenciales o con la lectura fallida: null, reintenta y no registra valores', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const missing = store({ '/p/spotify/client-id': 'synthetic-id' });
    const resolver = lazyCachedResolver({ SSM_PARAMETER_PREFIX: '/p' }, () => missing.parameters);
    expect(await resolver()).toBeNull();
    expect(await resolver()).toBeNull();
    expect(missing.reads).toHaveLength(2);
    const failing = store(CREDENTIALS, true);
    expect(
      await lazyCachedResolver({ SSM_PARAMETER_PREFIX: '/p' }, () => failing.parameters)(),
    ).toBeNull();
    const logged = error.mock.calls.map((args) => String(args[0])).join('\n');
    expect(logged).toContain('playback-credentials-unavailable');
    expect(logged).not.toMatch(/synthetic|\/p\/spotify|AccessDenied/);
  });

  it('extremo a extremo con fetch simulado: token, búsqueda por ISRC y solo el ID', async () => {
    const { parameters } = store(CREDENTIALS);
    const requests: string[] = [];
    const fetch = (input: string | URL | Request) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      const body = url.pathname.endsWith('/token')
        ? { access_token: 'synthetic-token', expires_in: 3600 }
        : {
            tracks: {
              items: [
                {
                  id: TRACK_ID,
                  name: 'Faro Azul',
                  duration_ms: 200_000,
                  is_playable: true,
                  artists: [{ name: 'Los Inventados' }],
                  album: { name: 'Primer Disco', album_type: 'album', release_date: '1991' },
                },
              ],
            },
          };
      return Promise.resolve(new Response(JSON.stringify(body)));
    };
    const resolver = lazyCachedResolver({ SSM_PARAMETER_PREFIX: '/p' }, () => parameters, {
      fetch,
    });
    const source = createPlaybackSource({
      catalog: new InMemoryCatalogRepository({ works: [WORK], artists: [ARTIST], xrefs: {} }),
      readLink: () => Promise.resolve({}),
      resolver,
    });
    const target = { workId: 'wrk_1', recordingId: 'rec_1' };
    expect(await source.resolve(target)).toEqual(AVAILABLE);
    // La segunda vez sale de la caché en memoria.
    expect(await source.resolve(target)).toEqual(AVAILABLE);
    expect(requests).toEqual(['/api/token', '/v1/search']);
  });
});

describe('plazo de la resolución', () => {
  it('corta antes de una solicitud que no termina en el plazo y no se cachea', async () => {
    let at = 0;
    const inner: PlaybackResolver = {
      async resolve(_query, scope?: ResolveScope) {
        for (let i = 0; i < 7; i += 1) {
          scope?.beforeRequest?.();
          at += 1_000;
        }
        return AVAILABLE;
      },
    };
    const cache = createCachedResolver({
      resolver: withDeadline(inner, { now: () => at }),
      now: () => at,
    });
    const query: PlaybackQuery = { title: 't', artist: 'a', isrcs: [] };
    expect(await cache.resolve('k', query)).toEqual({ kind: 'error', error: 'timeout' });
    expect(cache.size()).toBe(0);
    // Con 6 s y solicitudes de 1,5 s como máximo entran cinco búsquedas de 1 s.
    expect(at).toBe(5_000);
    expect(PLAYBACK_DEADLINE_MS).toBeLessThan(10_000);
  });

  it('pasa el límite por minuto de la caché', async () => {
    const inner: PlaybackResolver = {
      async resolve(_query, scope?: ResolveScope) {
        scope?.beforeRequest?.();
        return AVAILABLE;
      },
    };
    const cache = createCachedResolver({ resolver: withDeadline(inner), maxRequestsPerMinute: 0 });
    expect(await cache.resolve('k', { title: 't', artist: 'a', isrcs: [] })).toEqual({
      kind: 'error',
      error: 'rate-limited',
    });
  });
});

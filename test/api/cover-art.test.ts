import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from 'aws-lambda';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiHandler } from '../../src/api/app.ts';
import type { CoverArtResponse, ErrorResponse } from '../../src/api/contracts.ts';
import {
  albumKey,
  createCoverArtSource,
  type CoverArtSource,
  type CoverArtTarget,
} from '../../src/api/cover-art.ts';
import type { ExtraProjection, ExtraSource } from '../../src/api/extras.ts';
import { InMemoryCatalogRepository } from '../../src/catalog/in-memory-repository.ts';
import type { Artist, Recording, Sourced, Work } from '../../src/catalog/types.ts';
import { InMemoryTrackRepository } from '../../src/tracks/in-memory-repository.ts';
import type { DailyTrack } from '../../src/tracks/types.ts';
import { DESCRIPTION } from '../support/music.ts';

// Datos inventados: ningún MBID corresponde a un disco real.
const MBID = '00000000-0000-4000-8000-000000000001';
const NOW = new Date('2027-01-10T12:00:00Z');
const context = { getRemainingTimeInMillis: () => 30_000 } as unknown as Context;

const track = (date: string, extra: Partial<DailyTrack> = {}): DailyTrack => ({
  date,
  title: `Track ${date}`,
  artist: 'Artist',
  album: 'Primer Disco',
  releaseYear: 1991,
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
  album: 'Primer Disco',
  releaseYear: 1991,
  description: DESCRIPTION,
  descriptionEn: 'An extra note written by hand for the English edition of Daywave today.',
  workId: 'wrk_1',
  recordingId: 'rec_1',
  ...overrides,
});

const extras = (items: ExtraProjection[]): ExtraSource => ({
  list: () => Promise.resolve(items),
  get: (date, id) =>
    Promise.resolve(items.find((item) => item.date === date && item.id === id) ?? null),
});

function fakeCoverArt(answer: string | null | Error = MBID) {
  const targets: CoverArtTarget[] = [];
  const source: CoverArtSource = {
    releaseGroupOf: (target) => {
      targets.push(target);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  };
  return { source, targets };
}

async function call(
  path: string,
  {
    coverArt,
    extraSource,
    query,
  }: { coverArt?: CoverArtSource; extraSource?: ExtraSource; query?: Record<string, string> } = {},
) {
  const handler = createApiHandler({
    repository: new InMemoryTrackRepository([track('2027-01-10'), track('2027-01-11')]),
    now: () => NOW,
    ...(coverArt && { coverArt }),
    ...(extraSource && { extras: extraSource }),
  });
  const response = (await handler(
    {
      version: '2.0',
      rawPath: path,
      queryStringParameters: query,
      requestContext: { requestId: 'req-1', http: { method: 'GET', path } },
    } as unknown as APIGatewayProxyEventV2,
    context,
  )) as APIGatewayProxyStructuredResultV2;
  return {
    status: response.statusCode as number,
    headers: response.headers as Record<string, string>,
    body: JSON.parse(response.body as string) as unknown,
  };
}

const code = (body: unknown) => (body as ErrorResponse).error.code;

afterEach(() => vi.restoreAllMocks());

describe('GET /api/tracks/{date}/cover-art', () => {
  it('devuelve el MBID del disco de una edición visible', async () => {
    const { source, targets } = fakeCoverArt();
    const response = await call('/api/tracks/2027-01-10/cover-art', { coverArt: source });
    expect(response.status).toBe(200);
    expect(response.body).toStrictEqual<CoverArtResponse>({ data: { releaseGroupMbid: MBID } });
    expect(response.headers['cache-control']).toBe('private, no-cache');
    expect(targets).toEqual([{ workId: 'wrk_1', recordingId: 'rec_1', album: 'Primer Disco' }]);
  });

  it('no revela la tapa de una fecha que todavía no empezó en la zona pedida', async () => {
    const { source, targets } = fakeCoverArt();
    const response = await call('/api/tracks/2027-01-11/cover-art', {
      coverArt: source,
      query: { timezone: 'UTC' },
    });
    expect(response.status).toBe(404);
    expect(code(response.body)).toBe('TRACK_NOT_FOUND');
    expect(targets).toEqual([]);
  });

  it('responde 404 propio si la edición no tiene disco confirmado o no hay fuente', async () => {
    const none = await call('/api/tracks/2027-01-10/cover-art', {
      coverArt: fakeCoverArt(null).source,
    });
    expect(none.status).toBe(404);
    expect(code(none.body)).toBe('COVER_ART_NOT_FOUND');
    const missing = await call('/api/tracks/2027-01-10/cover-art');
    expect(missing.status).toBe(404);
    expect(code(missing.body)).toBe('COVER_ART_NOT_FOUND');
  });

  it('un fallo del catálogo es un 503 genérico que solo registra el tipo de error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await call('/api/tracks/2027-01-10/cover-art', {
      coverArt: fakeCoverArt(new TypeError('detalle interno')).source,
    });
    expect(response.status).toBe(503);
    expect(code(response.body)).toBe('COVER_ART_UNAVAILABLE');
    expect(JSON.stringify(error.mock.calls)).not.toContain('detalle interno');
  });

  it('rechaza una fecha inválida', async () => {
    const response = await call('/api/tracks/2027-02-30/cover-art', {
      coverArt: fakeCoverArt().source,
    });
    expect(response.status).toBe(400);
  });
});

describe('GET /api/extras/{date}/{id}/cover-art', () => {
  it('usa el disco de la extraordinaria visible', async () => {
    const { source, targets } = fakeCoverArt();
    const response = await call('/api/extras/2027-01-10/ext_aaaaaaaaaaaa/cover-art', {
      coverArt: source,
      extraSource: extras([extra()]),
    });
    expect(response.status).toBe(200);
    expect(targets).toEqual([{ workId: 'wrk_1', recordingId: 'rec_1', album: 'Primer Disco' }]);
  });

  it('no responde por una extraordinaria antes de su publishAt', async () => {
    const { source, targets } = fakeCoverArt();
    const response = await call('/api/extras/2027-01-10/ext_aaaaaaaaaaaa/cover-art', {
      coverArt: source,
      extraSource: extras([extra({ publishAt: '2027-01-10T13:00:00.000Z' })]),
    });
    expect(response.status).toBe(404);
    expect(code(response.body)).toBe('EXTRA_NOT_FOUND');
    expect(targets).toEqual([]);
  });
});

// Catálogo sintético mínimo.
const sourced = <T>(value: T): Sourced<T> => ({
  value,
  source: 'musicbrainz',
  retrievedAt: '2026-12-01T00:00:00.000Z',
  confidence: 'high',
});
const ARTIST: Artist = { id: 'art_1', name: sourced('Los Inventados'), relations: [], version: 1 };
const recording = (observed: Recording['observed']): Recording => ({
  id: 'rec_1',
  artistId: 'art_1',
  credit: 'Los Inventados',
  title: 'Faro Azul',
  type: 'studio',
  isrcs: [],
  album: sourced('Primer Disco'),
  year: sourced(1991),
  ...(observed && { observed }),
});
const work = (observed: Recording['observed']): Work => ({
  id: 'wrk_1',
  title: sourced('Faro Azul'),
  artistIds: ['art_1'],
  credit: sourced('Los Inventados'),
  identity: 'linked',
  recordings: [recording(observed)],
  preferredRecordingId: 'rec_1',
  genreSignals: [],
  genre: sourced('accepted'),
  recognition: {},
  verification: 'verified',
  confidence: 'high',
  cases: [],
  log: [],
  version: 1,
});
const sourceWith = (observed: Recording['observed']) =>
  createCoverArtSource({
    catalog: new InMemoryCatalogRepository({
      works: [work(observed)],
      artists: [ARTIST],
      xrefs: {},
    }),
  });
const target = (extra: Partial<CoverArtTarget> = {}): CoverArtTarget => ({
  workId: 'wrk_1',
  recordingId: 'rec_1',
  album: 'Primer Disco',
  ...extra,
});

describe('createCoverArtSource', () => {
  it('usa el release group del disco que eligió MusicBrainz si es el de la edición', async () => {
    const source = sourceWith({ album: 'Primer disco', releaseGroupMbid: MBID.toUpperCase() });
    await expect(source.releaseGroupOf(target({ album: 'PRIMER DISCO' }))).resolves.toBe(MBID);
  });

  it('no muestra la tapa de otro disco cuando el álbum de la edición es distinto', async () => {
    const source = sourceWith({ album: 'Grandes Éxitos', releaseGroupMbid: MBID });
    await expect(source.releaseGroupOf(target())).resolves.toBeNull();
  });

  it('sin obra, grabación, MBID válido o álbum observado no hay tapa', async () => {
    await expect(
      sourceWith({ album: 'Primer Disco' }).releaseGroupOf(target()),
    ).resolves.toBeNull();
    await expect(
      sourceWith({ album: 'Primer Disco', releaseGroupMbid: 'no-es-un-mbid' }).releaseGroupOf(
        target(),
      ),
    ).resolves.toBeNull();
    await expect(
      sourceWith({ releaseGroupMbid: MBID }).releaseGroupOf(target()),
    ).resolves.toBeNull();
    const source = sourceWith({ album: 'Primer Disco', releaseGroupMbid: MBID });
    await expect(source.releaseGroupOf(target({ recordingId: 'rec_2' }))).resolves.toBeNull();
    await expect(source.releaseGroupOf(target({ workId: 'wrk_2' }))).resolves.toBeNull();
    await expect(source.releaseGroupOf(target({ workId: undefined }))).resolves.toBeNull();
  });

  it('compara álbumes sin mayúsculas, acentos ni puntuación', () => {
    expect(albumKey('Blood Sugar Sex Magik')).toBe(albumKey('blood sugar sex magik'));
    expect(albumKey("(What's the Story) Morning Glory?")).toBe(
      albumKey('What’s The Story Morning Glory'),
    );
    expect(albumKey('Álbum')).toBe(albumKey('album'));
  });
});

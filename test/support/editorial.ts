/** Catálogo sintético y servicio editorial en memoria. Datos inventados: sin proveedores. */
import { InMemoryCatalogRepository } from '../../src/catalog/in-memory-repository.ts';
import type { CatalogRepository } from '../../src/catalog/repository.ts';
import type { Artist, Sourced, Work } from '../../src/catalog/types.ts';
import { createEditorialService } from '../../src/editorial/service.ts';
import { InMemoryEditorialStore, type EditorialStore } from '../../src/editorial/store.ts';
import { createRoutes } from '../../src/api/routes.ts';
import { createApiHandler } from '../../src/api/app.ts';
import type { TrackRepository } from '../../src/tracks/repository.ts';
import { InMemoryTrackRepository } from '../../src/tracks/in-memory-repository.ts';
import type { DailyTrack } from '../../src/tracks/types.ts';
import type { APIGatewayProxyEventV2, Context } from 'aws-lambda';

export const NOTES = {
  es: 'Una canción inventada para probar el modelo editorial, sin proveedores externos.',
  en: 'A made up song used to exercise the editorial model, with no external providers.',
};
export const BEFORE_LAUNCH = new Date('2026-12-12T12:00:00Z');
/** ID sintético con forma de ID de Spotify (22 caracteres): solo para probar que se rechaza. */
export const spotify = (n: number) => `synth${String(n).padStart(17, '0')}`;
/** Identificación propia sin objeciones (política de cero persistencia de Spotify). */
export const VERIFIED = { identification: 'verified' } as const;

const sourced = <T>(value: T): Sourced<T> => ({
  value,
  source: 'editorial',
  retrievedAt: '2026-12-01T00:00:00.000Z',
  confidence: 'high',
});

export const artist = (id: string, extra: Partial<Artist> = {}): Artist => ({
  id,
  name: sourced(`Artista ${id}`),
  relations: [],
  version: 1,
  ...extra,
});

export interface WorkSpec {
  artistId?: string;
  title?: string;
  album?: string | null;
  year?: number;
  genre?: 'accepted' | 'rejected' | 'review';
  identity?: Work['identity'];
  cases?: Work['cases'];
  confidence?: Work['confidence'];
}

export function work(n: number, spec: WorkSpec = {}): Work {
  const artistId = spec.artistId ?? `art_${n}`;
  const title = spec.title ?? `Tema ${n}`;
  const recording = (suffix: string) => ({
    id: `rec_${n}${suffix}`,
    artistId,
    credit: `Artista ${artistId}`,
    title,
    type: 'studio' as const,
    isrcs: [],
    ...(spec.album === null ? {} : { album: sourced(spec.album ?? `Disco ${n}`) }),
    year: sourced(spec.year ?? 1990),
  });
  return {
    id: `wrk_${n}`,
    title: sourced(title),
    artistIds: [artistId],
    credit: sourced(`Artista ${artistId}`),
    identity: spec.identity ?? 'linked',
    recordings: [recording(''), recording('b')],
    preferredRecordingId: `rec_${n}`,
    genreSignals: [],
    genre: sourced(spec.genre ?? 'accepted'),
    recognition: { listens: sourced(100) },
    verification: 'verified',
    confidence: spec.confidence ?? 'high',
    cases: spec.cases ?? [],
    log: [],
    version: 1,
  };
}

export const catalogSnapshot = (works: Work[], artists?: Artist[]) => ({
  works,
  artists:
    artists ?? [...new Set(works.map((w) => w.artistIds[0] as string))].map((id) => artist(id)),
  xrefs: {},
});

export function world(works: Work[], artists?: Artist[], start: Date = BEFORE_LAUNCH) {
  const clock = { now: start };
  const catalog: CatalogRepository = new InMemoryCatalogRepository(
    catalogSnapshot(works, artists),
    async (id) => (await store.get('WORKREF', id)) !== null,
  );
  const store: InMemoryEditorialStore = new InMemoryEditorialStore([], async (pk, id) => {
    const found = pk === 'WORK' ? await catalog.getWork(id) : null;
    return found && { pk, date: id, version: found.version, data: found };
  });
  return { ...editorial(store, catalog, clock), store, catalog, clock };
}

export function editorial(
  store: EditorialStore,
  catalog: CatalogRepository,
  clock: { now: Date } = { now: BEFORE_LAUNCH },
) {
  let sequence = 0;
  const service = createEditorialService({
    store,
    catalog,
    now: () => clock.now,
    newId: () => String((sequence += 1)).padStart(4, '0'),
  });

  /** Propone y aprueba la obra `n`, con su enlace. */
  async function approved(n: number, { link = true } = {}) {
    const { data } = await service.propose({ workId: `wrk_${n}`, notes: NOTES });
    await service.approve(data.id);
    if (link) await service.link(data.recordingId, VERIFIED);
    return data.id;
  }

  const projected = async () =>
    (await store.list('TRACK')).map(({ pk: _pk, ...track }) => track as unknown as DailyTrack);

  /** Lo que responde la API pública con la proyección actual. */
  async function publicGet(path: string, now: Date = clock.now, query?: Record<string, string>) {
    const tracks: TrackRepository = new InMemoryTrackRepository(await projected());
    const date = path.split('/')[3];
    const handler = createApiHandler({ repository: tracks, now: () => now });
    const response = (await handler(
      {
        version: '2.0',
        rawPath: path,
        queryStringParameters: query,
        ...(date && date !== 'today' && { pathParameters: { date } }),
        requestContext: { requestId: 'r', http: { method: 'GET', path } },
      } as unknown as APIGatewayProxyEventV2,
      { getRemainingTimeInMillis: () => 30_000 } as unknown as Context,
    )) as { statusCode: number; body: string };
    return { status: response.statusCode, body: response.body };
  }

  return { service, approved, projected, publicGet, routes: createRoutes };
}

import { describe, expect, it } from 'vitest';
import { InMemoryCatalogRepository } from '../../../src/catalog/in-memory-repository.ts';
import type { Artist, Work } from '../../../src/catalog/types.ts';
import {
  collectEphemerides,
  collectionKey,
  readCollectionStatus,
  type CollectorDeps,
  type IngestCommand,
} from '../../../src/ephemeris/collect/collector.ts';
import type { Observation } from '../../../src/ephemeris/collect/contract.ts';
import { ephemerisId, identityOf, type Ephemeris } from '../../../src/ephemeris/model.ts';
import { EditorialConflictError, InMemoryEditorialStore } from '../../../src/editorial/store.ts';
import { createTimeBudget } from '../../../src/shared/time-budget.ts';
import { makeEphemeris } from '../../support/ephemeris.ts';
import { catalogArtist, catalogWork } from './fixtures/catalog.ts';
import { fakeSources, wdDate, type FakeWorld } from './fixtures/fake-sources.ts';

const NOW = new Date('2026-12-13T09:00:00.000Z');
const mbid = (n: number) => `11111111-2222-3333-4444-${String(n).padStart(12, '0')}`;

/** Catálogo de `n` artistas persona con una obra cada uno, sin MBID de grabación ni de álbum. */
function world(n: number, { births = true } = {}) {
  const artists: Artist[] = [];
  const works: Work[] = [];
  const fake: FakeWorld = { lifeSpans: {}, wikidata: {} };
  for (let i = 1; i <= n; i++) {
    const id = `art_${String(i).padStart(3, '0')}`;
    artists.push(
      catalogArtist({
        id,
        mbid: { value: mbid(i), source: 'musicbrainz', retrievedAt: '', confidence: 'high' },
      }),
    );
    const work = catalogWork(
      { id: `wrk_${String(i).padStart(3, '0')}`, artistIds: [id] },
      { observed: {} },
    );
    delete work.mbWorkId;
    delete work.recordings[0]!.mbid;
    works.push(work);
    fake.lifeSpans![mbid(i)] = {
      mbid: mbid(i),
      type: 'Person',
      ...(births && { begin: `1960-01-${String((i % 28) + 1).padStart(2, '0')}` }),
    };
    if (births) {
      fake.wikidata![mbid(i)] = {
        items: [`Q${1000 + i}`],
        statements: [
          wdDate(
            `Q${1000 + i}`,
            'P569',
            `+1960-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,
          ),
        ],
      };
    }
  }
  return { artists, works, fake };
}

function setup(
  n = 3,
  { existing = [] as Ephemeris[], store = new InMemoryEditorialStore(), births = true } = {},
) {
  const { artists, works, fake } = world(n, { births });
  const { sources, calls } = fakeSources(fake);
  const ingested: { observations: Observation[]; command: IngestCommand }[] = [];
  const catalog = new InMemoryCatalogRepository({ works, artists, xrefs: {} });
  const deps: CollectorDeps = {
    store,
    catalog,
    sources,
    listEphemerides: () => Promise.resolve(existing),
    ingest: (observations, command) => {
      ingested.push({ observations, command });
      return Promise.resolve({
        items: observations.map(() => ({ outcome: 'created' as const, lostValidity: false })),
      });
    },
  };
  return { deps, calls, ingested, store, fake, catalog };
}

const roomy = (now = NOW) =>
  createTimeBudget({ deadlineMs: now.getTime() + 300_000, reserveMs: 0, now: () => now.getTime() });

const run = (deps: CollectorDeps, now = NOW, maxRequests = 1000, budget = roomy(now)) =>
  collectEphemerides(deps, { now, budget, maxRequests });

const birthId = (artistId: string) => ephemerisId(identityOf({ kind: 'birth', artistId }));

describe('recopilación mensual de efemérides', () => {
  it('primera corrida: consulta el catálogo por lotes, ingresa por objetivo y cierra el mes', async () => {
    const { deps, calls, ingested, store } = setup(3);
    const result = await run(deps);

    expect(result).toMatchObject({ status: 'ok', more: false });
    expect(result.counts).toMatchObject({ queried: 3, skipped: 0, observations: 3, newFound: 3 });
    // Un pedido a Wikidata para los tres artistas y uno a MusicBrainz por artista.
    expect(calls.filter((c) => c.startsWith('wd:'))).toEqual(['wd:artist:3']);
    expect(calls.filter((c) => c.startsWith('mb:'))).toHaveLength(3);
    expect(ingested).toHaveLength(3);
    expect(ingested.every((i) => /^ephc_202612_[A-Za-z0-9_-]{16}$/.test(i.command.requestId))).toBe(
      true,
    );
    expect(ingested.every((i) => i.command.actor === 'system')).toBe(true);
    expect(ingested[0]!.command.horizon).toEqual({ from: '2026-12-13', to: '2027-03-12' });

    const state = await readCollectionStatus(store, NOW);
    expect(state).toMatchObject({
      month: '2026-12',
      status: 'completed',
      window: { from: '2026-12-13', to: '2027-03-12' },
      counts: { targets: 3, queried: 3 },
    });
    expect(await store.list('EPHSCAN')).toHaveLength(3);
  });

  it('el resultado solo lleva contadores: ni títulos ni nombres', async () => {
    const { deps } = setup(2);
    const result = await run(deps);
    expect(JSON.stringify(result)).not.toMatch(/Artista|Canción|Nacimiento/);
  });

  it('una segunda corrida en el mismo mes no consulta nada', async () => {
    const { deps, calls } = setup(2);
    await run(deps);
    const before = calls.length;
    const again = await run(deps, new Date('2026-12-20T09:00:00.000Z'));
    expect(again).toMatchObject({ status: 'skipped', more: false });
    expect(calls).toHaveLength(before);
  });

  it('el mes siguiente no repite entidades ya consultadas sin novedades', async () => {
    const { deps, calls } = setup(2);
    await run(deps);
    const before = calls.length;
    const next = await run(deps, new Date('2027-01-02T09:00:00.000Z'));
    expect(next).toMatchObject({ status: 'ok', more: false });
    expect(next.counts).toMatchObject({ queried: 0, skipped: 2 });
    expect(calls).toHaveLength(before);
  });

  it('vuelve a consultar si cambió la identidad externa del objetivo', async () => {
    const { deps, calls, catalog } = setup(1);
    await run(deps);
    const artist = (await catalog.getArtist('art_001'))!;
    await catalog.commit({
      artists: [
        { ...artist, mbid: { ...artist.mbid!, value: mbid(99) }, version: artist.version + 1 },
      ],
    });
    const before = calls.length;
    const next = await run(deps, new Date('2027-01-02T09:00:00.000Z'));
    expect(next.counts).toMatchObject({ queried: 1 });
    expect(calls.slice(before)).toContain(`mb:artist:${mbid(99)}`);
  });

  it('vuelve a consultar una efeméride automática pendiente que cae en los próximos 90 días', async () => {
    const pending = makeEphemeris({
      id: birthId('art_001'),
      identity: identityOf({ kind: 'birth', artistId: 'art_001' }),
      kind: 'birth',
      month: 1,
      day: 20,
      year: 1960,
      status: 'pending',
      statusBasis: 'automatic',
    });
    const { deps } = setup(2, { existing: [pending] });
    await run(deps);
    const next = await run(deps, new Date('2027-01-02T09:00:00.000Z'));
    expect(next.counts).toMatchObject({ queried: 1, skipped: 1, knownFound: 1 });
  });

  it('no vuelve a consultar efemérides verificadas ni decididas por Mati', async () => {
    const base = {
      identity: identityOf({ kind: 'birth', artistId: 'art_001' }),
      kind: 'birth' as const,
      month: 1,
      day: 20,
      year: 1960,
    };
    for (const decided of [
      makeEphemeris({ ...base, id: birthId('art_001'), status: 'verified' }),
      makeEphemeris({ ...base, id: birthId('art_001'), status: 'pending', statusBasis: 'mati' }),
    ]) {
      const { deps } = setup(1, { existing: [decided] });
      await run(deps);
      const next = await run(deps, new Date('2027-01-02T09:00:00.000Z'));
      expect(next.counts).toMatchObject({ queried: 0, skipped: 1 });
    }
  });

  it('una marca de más de un año se renueva', async () => {
    const { deps } = setup(1);
    await run(deps, new Date('2026-12-13T09:00:00.000Z'));
    const later = await run(deps, new Date('2027-12-20T09:00:00.000Z'));
    expect(later.counts).toMatchObject({ queried: 1 });
  });

  it('artistas sin fechas se marcan y no se vuelven a consultar cada mes', async () => {
    const { deps, ingested, store } = setup(2, { births: false });
    const first = await run(deps);
    expect(first.counts).toMatchObject({ queried: 2, observations: 0 });
    expect(ingested).toHaveLength(0);
    expect(await store.list('EPHSCAN')).toHaveLength(2);
    const next = await run(deps, new Date('2027-01-02T09:00:00.000Z'));
    expect(next.counts).toMatchObject({ queried: 0, skipped: 2 });
  });
});

describe('presupuesto, límites y reanudación', () => {
  it('respeta el límite de pedidos y continúa desde el cursor en la corrida siguiente', async () => {
    const { deps, calls, store } = setup(5);
    // Wikidata + 2 artistas = 3 pedidos por corrida.
    const first = await run(deps, NOW, 3);
    expect(first).toMatchObject({ status: 'partial', more: true });
    expect(first.counts).toMatchObject({ queried: 2 });
    expect((await readCollectionStatus(store, NOW))?.cursor).toBe('art#art_002');

    const second = await run(deps, NOW, 3);
    expect(second.counts).toMatchObject({ queried: 2 });
    const third = await run(deps, NOW, 3);
    expect(third).toMatchObject({ status: 'ok', more: false });
    expect(third.counts).toMatchObject({ queried: 1 });

    const artistCalls = calls.filter((c) => c.startsWith('mb:artist:'));
    expect(new Set(artistCalls).size).toBe(artistCalls.length);
    expect((await readCollectionStatus(store, NOW))?.counts).toMatchObject({
      targets: 5,
      queried: 5,
      runs: 3,
    });
  });

  it('sin tiempo para un pedido no consulta nada', async () => {
    const { deps, calls } = setup(2);
    const tight = createTimeBudget({
      deadlineMs: NOW.getTime() + 1_000,
      reserveMs: 0,
      now: () => NOW.getTime(),
    });
    const result = await run(deps, NOW, 1000, tight);
    expect(result).toMatchObject({ status: 'partial', more: true });
    expect(calls).toHaveLength(0);
  });

  it('un lote nunca supera 50 objetivos aunque sobre presupuesto', async () => {
    const { deps, calls } = setup(60);
    const result = await run(deps);
    expect(result).toMatchObject({ status: 'ok', more: false });
    expect(calls.filter((c) => c.startsWith('wd:'))).toEqual(['wd:artist:50', 'wd:artist:10']);
  });
});

describe('fallas de proveedores y concurrencia', () => {
  it('una caída de proveedor no ingresa ni marca nada y espera antes de reintentar', async () => {
    const { deps, fake, ingested, store, calls } = setup(2);
    fake.down = { wikidata: true };
    const down = await run(deps);
    expect(down).toMatchObject({ status: 'partial', more: true });
    expect(down.counts).toMatchObject({ unavailable: 1, queried: 0 });
    expect(ingested).toHaveLength(0);
    expect(await store.list('EPHSCAN')).toHaveLength(0);
    const state = await readCollectionStatus(store, NOW);
    expect(state).toMatchObject({ status: 'running', lastError: { detail: 'source-error' } });
    expect(state?.cursor).toBeUndefined();

    fake.down = undefined;
    const before = calls.length;
    const soon = await run(deps, new Date(NOW.getTime() + 60_000));
    expect(soon).toMatchObject({ status: 'skipped', more: true });
    expect(calls).toHaveLength(before);

    const later = await run(deps, new Date(NOW.getTime() + 31 * 60_000));
    expect(later).toMatchObject({ status: 'ok', more: false });
    expect(ingested).toHaveLength(2);
  });

  it('un conflicto al ingresar deja el avance previo y repite con el mismo requestId', async () => {
    const { deps, ingested, store } = setup(3);
    let fail = true;
    const inner = deps.ingest;
    deps.ingest = (observations, command) => {
      if (observations[0]?.subject.artistId === 'art_002' && fail) {
        fail = false;
        return Promise.reject(new EditorialConflictError('EPH cambió'));
      }
      return inner(observations, command);
    };
    const first = await run(deps);
    expect(first).toMatchObject({ status: 'partial', more: true });
    expect((await readCollectionStatus(store, NOW))?.cursor).toBe('art#art_001');
    const second = await run(deps);
    expect(second).toMatchObject({ status: 'ok', more: false });
    const ids = ingested.map((i) => i.command.requestId);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
  });

  it('si la marca no llegó a guardarse, repetir el ingreso usa el mismo requestId', async () => {
    const store = new InMemoryEditorialStore();
    const real = store.transact.bind(store);
    let broken = true;
    store.transact = (writes) => {
      if (broken) {
        broken = false;
        return Promise.reject(new Error('DynamoDB no disponible'));
      }
      return real(writes);
    };
    const { deps, ingested } = setup(1, { store });
    await expect(run(deps)).rejects.toThrow('DynamoDB no disponible');
    await run(deps);
    expect(ingested).toHaveLength(2);
    expect(ingested[0]!.command.requestId).toBe(ingested[1]!.command.requestId);
  });

  it('otra corrida que avanzó el estado gana: esta termina parcial sin pisarlo', async () => {
    const { deps, store } = setup(2);
    const inner = deps.ingest;
    let raced = false;
    deps.ingest = async (observations, command) => {
      if (!raced) {
        raced = true;
        await store.transact([
          {
            type: 'put',
            item: {
              pk: 'JOB',
              date: collectionKey('2026-12'),
              month: '2026-12',
              status: 'running',
              cursor: 'zzz',
              version: 1,
            },
            expect: 'absent',
          },
        ]);
      }
      return inner(observations, command);
    };
    const result = await run(deps);
    expect(result).toMatchObject({ status: 'partial', more: true, reason: 'conflict' });
    expect((await readCollectionStatus(store, NOW))?.cursor).toBe('zzz');
  });
});

describe('orden del cursor', () => {
  it('ordena como compara el cursor: un id base64url con mayúscula no queda sin consultar', async () => {
    const { deps, calls, store } = setup(2);
    const ids = ['art_a', 'art_B'];
    deps.catalog = new InMemoryCatalogRepository({
      artists: ids.map((id, n) =>
        catalogArtist({
          id,
          mbid: { value: mbid(n + 1), source: 'musicbrainz', retrievedAt: '', confidence: 'high' },
        }),
      ),
      works: ids.map((id) => {
        const work = catalogWork({ id: `wrk_${id}`, artistIds: [id] }, { observed: {} });
        delete work.mbWorkId;
        delete work.recordings[0]!.mbid;
        return work;
      }),
      xrefs: {},
    });
    // Wikidata + 1 artista por corrida: el cursor queda entre los dos.
    await run(deps, NOW, 2);
    const second = await run(deps, NOW, 2);
    const third = await run(deps, NOW, 2);
    expect([second.status, third.status]).toContain('ok');
    expect(new Set(calls.filter((c) => c.startsWith('mb:artist:')))).toEqual(
      new Set([`mb:artist:${mbid(1)}`, `mb:artist:${mbid(2)}`]),
    );
    expect((await readCollectionStatus(store, NOW))?.counts).toMatchObject({ queried: 2 });
  });
});

describe('un objetivo que falla siempre', () => {
  const failing = (deps: CollectorDeps, broken: string) => {
    const inner = deps.sources.musicbrainz;
    deps.sources = {
      ...deps.sources,
      musicbrainz: {
        ...inner,
        artistLifeSpan: async (id) => {
          const result = await inner.artistLifeSpan(id);
          return id === broken
            ? { status: 'error', url: 'https://x.test', error: 'HTTP 502' }
            : result;
        },
      },
    };
  };
  const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

  it('tras tres ticks fallidos se saltea como no disponible y el mes se completa', async () => {
    const { deps, calls, store, ingested } = setup(3);
    failing(deps, mbid(2));
    const first = await run(deps);
    expect(first).toMatchObject({ status: 'partial', reason: 'source-unavailable' });
    expect((await readCollectionStatus(store, NOW))?.cursor).toBe('art#art_001');

    // El reintento consulta solo al objetivo que falló, para aislarlo del resto del lote.
    const before = calls.length;
    const second = await run(deps, later(31));
    expect(second).toMatchObject({ status: 'partial', reason: 'source-unavailable' });
    expect(calls.slice(before)).toEqual(['wd:artist:1', `mb:artist:${mbid(2)}`]);

    const third = await run(deps, later(62));
    expect(third).toMatchObject({ status: 'ok', more: false });
    const state = await readCollectionStatus(store, later(62));
    expect(state).toMatchObject({ status: 'completed', counts: { queried: 2, unavailable: 3 } });
    // Sin marca: el mes siguiente se vuelve a consultar; nada se ingresó por él.
    expect((await store.list('EPHSCAN')).map((m) => m.date)).toEqual([
      'art#art_001',
      'art#art_003',
    ]);
    expect(ingested.map((i) => i.observations[0]?.subject.artistId)).toEqual([
      'art_001',
      'art_003',
    ]);
  });

  it('si el objetivo vuelve a responder, la cuenta de fallas se reinicia', async () => {
    const { deps, store } = setup(3);
    const original = deps.sources;
    failing(deps, mbid(2));
    await run(deps);
    deps.sources = original;
    const recovered = await run(deps, later(31));
    expect(recovered).toMatchObject({ status: 'ok', more: false });
    const state = await readCollectionStatus(store, later(31));
    expect(state?.counts).toMatchObject({ queried: 3, unavailable: 1 });
    expect(state?.failures).toBeUndefined();
  });

  it('quedarse sin plazo de fuentes no cuenta como caída de proveedor', async () => {
    const { deps, store } = setup(2);
    deps.sources = {
      ...deps.sources,
      musicbrainz: {
        ...deps.sources.musicbrainz,
        artistLifeSpan: () =>
          Promise.resolve({ status: 'error', url: 'https://x.test', error: 'budget' }),
      },
      exhausted: () => true,
    };
    const result = await run(deps);
    expect(result).toMatchObject({ status: 'partial', more: true, reason: 'budget' });
    const state = await readCollectionStatus(store, NOW);
    expect(state?.retryAfter).toBeUndefined();
    expect(state?.lastError).toBeUndefined();
    expect(state?.failures).toBeUndefined();
  });
});

/** Recopilador con el servicio real del dominio y almacenamiento en memoria (sin red). */
import { describe, expect, it } from 'vitest';
import { InMemoryCatalogRepository } from '../../../src/catalog/in-memory-repository.ts';
import { collectEphemerides, collectionKey } from '../../../src/ephemeris/collect/collector.ts';
import { EPHEMERIS_PARTITION, ephemerisId, identityOf } from '../../../src/ephemeris/model.ts';
import { createEphemerisService } from '../../../src/ephemeris/service.ts';
import { InMemoryEditorialStore } from '../../../src/editorial/store.ts';
import { createTimeBudget } from '../../../src/shared/time-budget.ts';
import { catalogArtist, catalogWork } from './fixtures/catalog.ts';
import { fakeSources, wdDate, type FakeWorld } from './fixtures/fake-sources.ts';
import { MB_PERSON, MB_RECORDING, MB_RELEASE_GROUP, MB_WORK } from './fixtures/source-fakes.ts';

const MATI = { reason: 'revisión de Mati', principal: 'arn:aws:sts::1:mati' };
const birthId = ephemerisId(identityOf({ kind: 'birth', artistId: 'art_a' }));
const deathId = ephemerisId(identityOf({ kind: 'death', artistId: 'art_a' }));
const workId = ephemerisId(identityOf({ kind: 'work-anniversary', workId: 'wrk_1' }));

function fullWorld(): FakeWorld {
  return {
    lifeSpans: {
      [MB_PERSON]: { mbid: MB_PERSON, type: 'Person', begin: '1962-03-12', end: '2011-01-20' },
    },
    firstReleases: {
      [MB_RECORDING]: { mbid: MB_RECORDING, title: 'C', firstReleaseDate: '1991-09-24' },
      [MB_RELEASE_GROUP]: { mbid: MB_RELEASE_GROUP, title: 'A', firstReleaseDate: '1991-09-24' },
    },
    wikidata: {
      [MB_PERSON]: {
        items: ['Q100'],
        statements: [
          wdDate('Q100', 'P569', '+1962-03-12T00:00:00Z'),
          wdDate('Q100', 'P570', '+2011-01-20T00:00:00Z'),
        ],
      },
      [MB_WORK]: { items: ['Q200'], statements: [wdDate('Q200', 'P577', '+1991-09-24T00:00:00Z')] },
      [MB_RELEASE_GROUP]: {
        items: ['Q300'],
        // Solo referencia a MusicBrainz: no es una fuente independiente.
        statements: [
          wdDate('Q300', 'P577', '+1991-09-24T00:00:00Z', {
            references: [{ statedIn: 'Q14005' }],
          }),
        ],
      },
    },
  };
}

function setup(fake = fullWorld()) {
  const store = new InMemoryEditorialStore();
  const catalog = new InMemoryCatalogRepository({
    works: [catalogWork({ id: 'wrk_1' })],
    artists: [catalogArtist({ id: 'art_a' })],
    xrefs: {},
  });
  const clock = { now: new Date('2026-12-13T09:00:00.000Z') };
  let seq = 0;
  const service = createEphemerisService({
    store,
    catalog,
    now: () => clock.now,
    newId: () => `id${String((seq += 1)).padStart(4, '0')}`,
  });
  const { sources, calls } = fakeSources(fake);
  const deps = {
    store,
    catalog,
    sources,
    listEphemerides: () => service.repository.listAll(),
    ingest: service.ingest,
  };
  const run = () =>
    collectEphemerides(deps, {
      now: clock.now,
      budget: createTimeBudget({
        deadlineMs: clock.now.getTime() + 300_000,
        reserveMs: 0,
        now: () => clock.now.getTime(),
      }),
      maxRequests: 100,
    });
  const status = async (id: string) =>
    (await service.repository.listAll()).find((e) => e.id === id);
  return { store, service, clock, run, status, calls };
}

describe('recopilación con el dominio real', () => {
  it('crea registros con procedencia; verifica solo lo que el contraste permite', async () => {
    const { run, status, store } = setup();
    const result = await run();
    expect(result).toMatchObject({ status: 'ok', counts: { newFound: 4, invalid: 0 } });

    expect(await status(birthId)).toMatchObject({ status: 'verified', origin: 'collector' });
    // Un fallecimiento es memoria: solo Mati lo verifica.
    expect(await status(deathId)).toMatchObject({ status: 'pending', mourning: true });
    expect(await status(workId)).toMatchObject({ status: 'verified' });
    const album = (await store.list(EPHEMERIS_PARTITION))
      .map((i) => i.data as { kind: string; status: string; reviewReasons: string[] })
      .find((e) => e.kind === 'album-anniversary');
    expect(album).toMatchObject({ status: 'pending' });
    expect(album?.reviewReasons).toContain('not-independent');
    expect((await status(birthId))?.sources.map((s) => s.provider)).toEqual([
      'musicbrainz',
      'wikidata',
    ]);
  });

  it('repetir la corrida tras perder el estado no duplica ni cambia nada', async () => {
    const { run, store } = setup();
    await run();
    const before = await store.list(EPHEMERIS_PARTITION);
    const events = (await store.list('EVENT#2026')).length;
    await store.transact([{ type: 'delete', key: { pk: 'JOB', date: collectionKey('2026-12') } }]);
    for (const marker of await store.list('EPHSCAN')) {
      await store.transact([{ type: 'delete', key: { pk: 'EPHSCAN', date: marker.date } }]);
    }
    const again = await run();
    expect(again).toMatchObject({ status: 'ok', counts: { newFound: 0, knownFound: 4 } });
    expect(await store.list(EPHEMERIS_PARTITION)).toEqual(before);
    expect((await store.list('EVENT#2026')).length).toBe(events);
  });

  it('una recopilación posterior no pisa lo que Mati rechazó', async () => {
    const { run, status, service, clock } = setup();
    await run();
    await service.reject(birthId, { ...MATI, requestId: 'req_rechazo_1' });
    clock.now = new Date('2028-01-05T09:00:00.000Z');
    const later = await run();
    expect(later.counts).toMatchObject({ queried: 3 });
    expect(await status(birthId)).toMatchObject({ status: 'rejected', statusBasis: 'mati' });
  });

  it('fuentes que dejan de coincidir bajan a pendiente lo verificado automáticamente', async () => {
    const fake = fullWorld();
    const { run, status, clock } = setup(fake);
    await run();
    fake.lifeSpans![MB_PERSON] = { ...fake.lifeSpans![MB_PERSON]!, begin: '1962-03-14' };
    clock.now = new Date('2028-01-05T09:00:00.000Z');
    const later = await run();
    expect(later.counts).toMatchObject({ lostValidity: 1 });
    expect(await status(birthId)).toMatchObject({ status: 'pending' });
    expect((await status(birthId))?.reviewReasons).toContain('sources-disagree');
  });
});

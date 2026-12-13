import { describe, expect, it } from 'vitest';
import { InMemoryCatalogRepository } from '../../../src/catalog/in-memory-repository.ts';
import { recheckEphemeris } from '../../../src/ephemeris/collect/recheck.ts';
import { ephemerisId, identityOf, type Ephemeris } from '../../../src/ephemeris/model.ts';
import { makeEphemeris } from '../../support/ephemeris.ts';
import { catalogArtist, catalogWork } from './fixtures/catalog.ts';
import { fakeSources, wdDate, type FakeWorld } from './fixtures/fake-sources.ts';
import { MB_PERSON, MB_RECORDING, MB_RELEASE_GROUP, MB_WORK } from './fixtures/source-fakes.ts';

const catalog = () =>
  new InMemoryCatalogRepository({
    works: [catalogWork({ id: 'wrk_1' })],
    artists: [catalogArtist({ id: 'art_a' })],
    xrefs: {},
  });

const birth = (overrides: Partial<Ephemeris> = {}) => {
  const identity = identityOf({ kind: 'birth', artistId: 'art_a' });
  return makeEphemeris({
    id: ephemerisId(identity),
    identity,
    kind: 'birth',
    month: 3,
    day: 12,
    year: 1962,
    status: 'verified',
    entities: { artistIds: ['art_a'], workIds: [], musicbrainz: [MB_PERSON], wikidata: ['Q100'] },
    ...overrides,
  });
};

const personWorld = (wdTime = '+1962-03-12T00:00:00Z', mbBegin = '1962-03-12'): FakeWorld => ({
  lifeSpans: { [MB_PERSON]: { mbid: MB_PERSON, type: 'Person', begin: mbBegin } },
  wikidata: { [MB_PERSON]: { items: ['Q100'], statements: [wdDate('Q100', 'P569', wdTime)] } },
});

describe('reverificación de una efeméride contra las fuentes', () => {
  it('confirma cuando las fuentes siguen de acuerdo con el valor registrado', async () => {
    const { sources } = fakeSources(personWorld());
    const check = await recheckEphemeris(birth(), { catalog: catalog(), sources });
    expect(check.outcome).toBe('confirmed');
    expect(check.sources?.map((s) => s.provider)).toEqual(['musicbrainz', 'wikidata']);
  });

  it('contradice cuando las fuentes acuerdan otro valor', async () => {
    const { sources } = fakeSources(personWorld('+1962-03-13T00:00:00Z', '1962-03-13'));
    const check = await recheckEphemeris(birth(), { catalog: catalog(), sources });
    expect(check).toMatchObject({ outcome: 'contradicted', detail: 'value-changed' });
  });

  it('contradice cuando las fuentes ya no coinciden entre sí', async () => {
    const { sources } = fakeSources(personWorld('+1962-03-14T00:00:00Z'));
    const check = await recheckEphemeris(birth(), { catalog: catalog(), sources });
    expect(check).toMatchObject({ outcome: 'contradicted', detail: 'sources-disagree' });
  });

  it('una caída de proveedor no invalida: queda como no disponible', async () => {
    const { sources } = fakeSources({ ...personWorld(), down: { musicbrainz: true } });
    const check = await recheckEphemeris(birth(), { catalog: catalog(), sources });
    expect(check).toMatchObject({ outcome: 'unavailable', detail: 'source-error' });
  });

  it('sin fuente que la respalde queda insuficiente', async () => {
    const { sources } = fakeSources({
      lifeSpans: { [MB_PERSON]: { mbid: MB_PERSON, type: 'Person' } },
    });
    const check = await recheckEphemeris(birth(), { catalog: catalog(), sources });
    expect(check).toMatchObject({ outcome: 'insufficient', detail: 'missing-source' });
  });

  it('usa la identidad vigente del catálogo, no la guardada en el registro', async () => {
    const { sources, calls } = fakeSources(personWorld());
    await recheckEphemeris(
      birth({
        entities: { artistIds: ['art_a'], workIds: [], musicbrainz: ['viejo'], wikidata: [] },
      }),
      { catalog: catalog(), sources },
    );
    expect(calls).toContain(`mb:artist:${MB_PERSON}`);
  });

  it('obra y álbum se reconsultan por sus identificadores', async () => {
    const { sources, calls } = fakeSources({
      firstReleases: {
        [MB_RECORDING]: { mbid: MB_RECORDING, title: 'C', firstReleaseDate: '1997-05-21' },
        [MB_RELEASE_GROUP]: { mbid: MB_RELEASE_GROUP, title: 'A', firstReleaseDate: '1997-05-21' },
      },
      wikidata: {
        [MB_WORK]: { items: ['Q1'], statements: [wdDate('Q1', 'P577', '+1997-05-21T00:00:00Z')] },
        [MB_RELEASE_GROUP]: {
          items: ['Q2'],
          statements: [wdDate('Q2', 'P577', '+1997-05-21T00:00:00Z')],
        },
      },
    });
    const work = makeEphemeris({
      status: 'verified',
      identity: identityOf({ kind: 'work-anniversary', workId: 'wrk_1' }),
      id: ephemerisId(identityOf({ kind: 'work-anniversary', workId: 'wrk_1' })),
      entities: { artistIds: ['art_a'], workIds: ['wrk_1'], musicbrainz: [], wikidata: [] },
    });
    const albumIdentity = identityOf({
      kind: 'album-anniversary',
      releaseGroupMbid: MB_RELEASE_GROUP,
    });
    const album = makeEphemeris({
      kind: 'album-anniversary',
      status: 'verified',
      identity: albumIdentity,
      id: ephemerisId(albumIdentity),
      entities: {
        artistIds: ['art_a'],
        workIds: ['wrk_1'],
        musicbrainz: [MB_RELEASE_GROUP],
        wikidata: [],
        releaseGroupMbid: MB_RELEASE_GROUP,
      },
    });
    expect((await recheckEphemeris(work, { catalog: catalog(), sources })).outcome).toBe(
      'confirmed',
    );
    expect((await recheckEphemeris(album, { catalog: catalog(), sources })).outcome).toBe(
      'confirmed',
    );
    expect(calls).toContain(`mb:recording:${MB_RECORDING}`);
    expect(calls).toContain(`mb:release-group:${MB_RELEASE_GROUP}`);
  });

  it('una obra fusionada se reverifica con la obra vigente del registro', async () => {
    const { sources } = fakeSources({
      firstReleases: {
        [MB_RECORDING]: { mbid: MB_RECORDING, title: 'C', firstReleaseDate: '1997-05-21' },
      },
      wikidata: {
        [MB_WORK]: { items: ['Q1'], statements: [wdDate('Q1', 'P577', '+1997-05-21T00:00:00Z')] },
      },
    });
    const merged = new InMemoryCatalogRepository({
      works: [
        catalogWork({ id: 'wrk_1' }),
        { ...catalogWork({ id: 'wrk_old' }), mergedInto: 'wrk_1' },
      ],
      artists: [catalogArtist({ id: 'art_a' })],
      xrefs: {},
    });
    const identity = identityOf({ kind: 'work-anniversary', workId: 'wrk_1' });
    const work = makeEphemeris({
      status: 'verified',
      identity,
      id: ephemerisId(identity),
      entities: {
        artistIds: ['art_a'],
        workIds: ['wrk_old', 'wrk_1'],
        musicbrainz: [],
        wikidata: [],
      },
    });
    expect((await recheckEphemeris(work, { catalog: merged, sources })).outcome).toBe('confirmed');
  });

  it('una efeméride manual o sin entidad en el catálogo no se reconsulta', async () => {
    const { sources, calls } = fakeSources(personWorld());
    const manual = makeEphemeris({ kind: 'argentine-date', identity: 'argentine-date|x' });
    expect(await recheckEphemeris(manual, { catalog: catalog(), sources })).toMatchObject({
      outcome: 'insufficient',
      detail: 'not-collectable',
    });
    const gone = birth({
      entities: { artistIds: ['art_zz'], workIds: [], musicbrainz: [], wikidata: [] },
    });
    expect(await recheckEphemeris(gone, { catalog: catalog(), sources })).toMatchObject({
      outcome: 'insufficient',
      detail: 'entity-missing',
    });
    expect(calls).toHaveLength(0);
  });
});

import { describe, expect, it } from 'vitest';
import { InMemoryCatalogRepository } from '../../../src/catalog/in-memory-repository.ts';
import { buildTargets, ephemerisIdsOf } from '../../../src/ephemeris/collect/targets.ts';
import { ephemerisId, identityOf } from '../../../src/ephemeris/model.ts';
import { catalogArtist, catalogWork } from './fixtures/catalog.ts';
import { MB_PERSON, MB_RECORDING, MB_RELEASE_GROUP, MB_WORK } from './fixtures/source-fakes.ts';

const catalog = (
  works = [catalogWork({ id: 'wrk_1' })],
  artists = [catalogArtist({ id: 'art_a' })],
) => new InMemoryCatalogRepository({ works, artists, xrefs: {} });

describe('objetivos de la recopilación', () => {
  it('artista principal, obra y álbum del catálogo, por identidad canónica y MBID', async () => {
    expect(await buildTargets(catalog())).toEqual([
      {
        key: 'art#art_a',
        type: 'artist',
        artistId: 'art_a',
        mbid: MB_PERSON,
        name: 'Artista de prueba',
        workIds: ['wrk_1'],
      },
      {
        key: `rg#${MB_RELEASE_GROUP}`,
        type: 'album',
        releaseGroupMbid: MB_RELEASE_GROUP,
        album: 'Álbum de prueba',
        artistIds: ['art_a'],
        workIds: ['wrk_1'],
      },
      {
        key: 'wrk#wrk_1',
        type: 'work',
        workId: 'wrk_1',
        title: 'Canción de prueba',
        artistIds: ['art_a'],
        recordingMbid: MB_RECORDING,
        workMbid: MB_WORK,
      },
    ]);
  });

  it('dos obras del mismo álbum y artista generan un solo objetivo de cada uno', async () => {
    const targets = await buildTargets(
      catalog([catalogWork({ id: 'wrk_1' }), catalogWork({ id: 'wrk_2' }, { id: 'rec_2' })]),
    );
    expect(targets.map((t) => t.key)).toEqual([
      'art#art_a',
      `rg#${MB_RELEASE_GROUP}`,
      'wrk#wrk_1',
      'wrk#wrk_2',
    ]);
    expect(targets[1]).toMatchObject({ workIds: ['wrk_1', 'wrk_2'] });
  });

  it('una obra fusionada no se consulta: la canónica la representa', async () => {
    const targets = await buildTargets(
      catalog([catalogWork({ id: 'wrk_1', mergedInto: 'wrk_2' })]),
    );
    expect(targets).toEqual([]);
  });

  it('un artista sin MBID no se busca por nombre', async () => {
    const noMbid = catalogArtist({ id: 'art_a' });
    delete noMbid.mbid;
    const targets = await buildTargets(catalog(undefined, [noMbid]));
    expect(targets.map((t) => t.type)).toEqual(['album', 'work']);
  });

  it('una obra sin identificadores de MusicBrainz no es objetivo', async () => {
    const work = catalogWork({ id: 'wrk_1' }, { mbid: undefined, observed: {} });
    delete work.mbWorkId;
    const targets = await buildTargets(catalog([work]));
    expect(targets.map((t) => t.type)).toEqual(['artist']);
  });

  it('cada objetivo sabe qué efemérides produce', () => {
    expect(
      ephemerisIdsOf({
        key: 'art#art_a',
        type: 'artist',
        artistId: 'art_a',
        mbid: MB_PERSON,
        name: 'x',
        workIds: [],
      }),
    ).toEqual([
      ephemerisId(identityOf({ kind: 'birth', artistId: 'art_a' })),
      ephemerisId(identityOf({ kind: 'death', artistId: 'art_a' })),
    ]);
    expect(
      ephemerisIdsOf({
        key: 'wrk#wrk_1',
        type: 'work',
        workId: 'wrk_1',
        title: 'x',
        artistIds: [],
      }),
    ).toEqual([ephemerisId(identityOf({ kind: 'work-anniversary', workId: 'wrk_1' }))]);
  });
});

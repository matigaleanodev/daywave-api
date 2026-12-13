import { describe, expect, it } from 'vitest';
import { probeTargets } from '../../../src/ephemeris/collect/probe.ts';
import type { Target } from '../../../src/ephemeris/collect/targets.ts';
import { fakeSources, wdDate } from './fixtures/fake-sources.ts';
import {
  MB_GROUP,
  MB_PERSON,
  MB_RECORDING,
  MB_RELEASE_GROUP,
  MB_WORK,
} from './fixtures/source-fakes.ts';

const artist: Target = {
  key: 'art#art_a',
  type: 'artist',
  artistId: 'art_a',
  mbid: MB_PERSON,
  name: 'Artista A',
  workIds: ['wrk_1'],
};
const work: Target = {
  key: 'wrk#wrk_1',
  type: 'work',
  workId: 'wrk_1',
  title: 'Canción',
  artistIds: ['art_a'],
  recordingMbid: MB_RECORDING,
  workMbid: MB_WORK,
};
const album: Target = {
  key: `rg#${MB_RELEASE_GROUP}`,
  type: 'album',
  releaseGroupMbid: MB_RELEASE_GROUP,
  album: 'Álbum',
  artistIds: ['art_a'],
  workIds: ['wrk_1'],
};

describe('consulta de un lote de objetivos', () => {
  it('artista persona: nacimiento y muerte con entidades canónicas y procedencia', async () => {
    const { sources } = fakeSources({
      lifeSpans: {
        [MB_PERSON]: { mbid: MB_PERSON, type: 'Person', begin: '1962-03-12', end: '2011-07-23' },
      },
      wikidata: {
        [MB_PERSON]: {
          items: ['Q100'],
          statements: [
            wdDate('Q100', 'P569', '+1962-03-12T00:00:00Z'),
            wdDate('Q100', 'P570', '+2011-07-23T00:00:00Z'),
          ],
        },
      },
    });
    const outcome = (await probeTargets([artist], sources)).get(artist.key);
    expect(outcome?.status).toBe('ok');
    const observations = outcome?.status === 'ok' ? outcome.observations : [];
    expect(observations.map((o) => o.kind)).toEqual(['birth', 'death']);
    expect(observations[0]).toMatchObject({
      subject: { artistId: 'art_a' },
      label: 'Nacimiento de Artista A',
      value: { year: 1962, month: 3, day: 12, precision: 'day' },
      recurrence: 'annual',
      entities: {
        artistIds: ['art_a'],
        workIds: ['wrk_1'],
        musicbrainz: [MB_PERSON],
        wikidata: ['Q100'],
      },
      assessment: { outcome: 'agree', reasons: [] },
    });
    expect(observations[1]?.assessment.reasons).toContain('mourning');
  });

  it('un grupo no tiene nacimiento ni muerte', async () => {
    const group = { ...artist, mbid: MB_GROUP };
    const { sources } = fakeSources({
      lifeSpans: { [MB_GROUP]: { mbid: MB_GROUP, type: 'Group', begin: '1983' } },
    });
    expect((await probeTargets([group], sources)).get(group.key)).toEqual({
      status: 'ok',
      observations: [],
    });
  });

  it('obra y álbum: publicación original contrastada', async () => {
    const { sources } = fakeSources({
      firstReleases: {
        [MB_RECORDING]: { mbid: MB_RECORDING, title: 'Canción', firstReleaseDate: '1991-09-24' },
        [MB_RELEASE_GROUP]: {
          mbid: MB_RELEASE_GROUP,
          title: 'Álbum',
          firstReleaseDate: '1991-09-24',
        },
      },
      wikidata: {
        [MB_WORK]: { items: ['Q5'], statements: [wdDate('Q5', 'P577', '+1991-09-24T00:00:00Z')] },
        [MB_RELEASE_GROUP]: {
          items: ['Q7'],
          statements: [wdDate('Q7', 'P577', '+1991-09-24T00:00:00Z')],
        },
      },
    });
    const works = await probeTargets([work], sources);
    expect(works.get(work.key)).toMatchObject({
      status: 'ok',
      observations: [
        {
          kind: 'work-anniversary',
          subject: { workId: 'wrk_1' },
          label: 'Publicación de «Canción»',
          entities: { workIds: ['wrk_1'], musicbrainz: [MB_RECORDING, MB_WORK], wikidata: ['Q5'] },
          assessment: { outcome: 'agree' },
        },
      ],
    });
    const albums = await probeTargets([album], sources);
    expect(albums.get(album.key)).toMatchObject({
      status: 'ok',
      observations: [
        {
          kind: 'album-anniversary',
          subject: { releaseGroupMbid: MB_RELEASE_GROUP },
          label: 'Publicación del álbum «Álbum»',
          entities: { releaseGroupMbid: MB_RELEASE_GROUP, workIds: ['wrk_1'], wikidata: ['Q7'] },
        },
      ],
    });
  });

  it('una obra sin MBID de obra se busca en Wikidata por la grabación', async () => {
    const byRecording = structuredClone(work) as Extract<Target, { type: 'work' }>;
    delete byRecording.workMbid;
    const { sources, calls } = fakeSources({});
    await probeTargets([byRecording], sources);
    expect(calls).toContain('wd:recording:1');
  });

  it('un lote usa una sola consulta a Wikidata y una a MusicBrainz por objetivo', async () => {
    const other = { ...artist, key: 'art#art_b', artistId: 'art_b', mbid: MB_GROUP };
    const { sources, calls } = fakeSources({});
    await probeTargets([artist, other], sources);
    expect(calls.filter((c) => c.startsWith('wd:'))).toEqual(['wd:artist:2']);
    expect(calls.filter((c) => c.startsWith('mb:'))).toHaveLength(2);
  });

  it('sin datos en ninguna fuente no hay observación', async () => {
    const { sources } = fakeSources({});
    expect((await probeTargets([work], sources)).get(work.key)).toEqual({
      status: 'ok',
      observations: [],
    });
  });

  it('un proveedor caído deja el objetivo sin resultado, nunca como ausencia', async () => {
    for (const down of [{ musicbrainz: true }, { wikidata: true }]) {
      const { sources } = fakeSources({ down });
      expect((await probeTargets([artist], sources)).get(artist.key)).toMatchObject({
        status: 'unavailable',
      });
    }
  });

  it('si falló la consulta de Wikidata del lote no se llama a MusicBrainz', async () => {
    const other = { ...artist, key: 'art#art_b', artistId: 'art_b', mbid: MB_GROUP };
    for (const batch of [[artist, other], [work], [album]]) {
      const { sources, calls } = fakeSources({ down: { wikidata: true } });
      const outcomes = await probeTargets(batch, sources);
      expect([...outcomes.values()].map((o) => o.status)).toEqual(batch.map(() => 'unavailable'));
      expect(calls.filter((c) => c.startsWith('mb:'))).toEqual([]);
    }
  });

  it('el primer error de MusicBrainz corta el lote: el resto queda no disponible sin pedir', async () => {
    const third = { ...artist, key: 'art#art_c', artistId: 'art_c', mbid: MB_GROUP };
    const { sources, calls } = fakeSources({ down: { musicbrainz: true } });
    const outcomes = await probeTargets([artist, third], sources);
    expect([...outcomes.values()].map((o) => o.status)).toEqual(['unavailable', 'unavailable']);
    expect(calls.filter((c) => c.startsWith('mb:'))).toEqual([`mb:artist:${MB_PERSON}`]);
  });

  it('rechaza lotes mezclados', async () => {
    const { sources } = fakeSources({});
    await expect(probeTargets([artist, work], sources)).rejects.toThrow();
  });
});

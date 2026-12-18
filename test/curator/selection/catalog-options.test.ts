/**
 * Discografía ofrecida al modelo: sin orden de popularidad (J-2, J-3), distintas etapas del
 * artista, reparto entre artistas y sin nada de Spotify.
 */
import { describe, expect, it } from 'vitest';
import { catalogOptions } from '../../../src/curator/selection/catalog-options.ts';
import { assertSpotifyFree } from '../../../src/curator/spotify-guard.ts';
import type { Work } from '../../../src/catalog/types.ts';
import { work } from '../../support/editorial.ts';

const sourced = <T>(value: T) => ({
  value,
  source: 'listenbrainz' as const,
  retrievedAt: '2026-12-01T00:00:00.000Z',
  confidence: 'high' as const,
});

const withRecognition = (w: Work, listens: number, rank: number): Work => ({
  ...w,
  recognition: { listens: sourced(listens), artistRank: sourced(rank) },
});

function discography() {
  return [
    ...[1, 2, 3, 4, 5, 6].map((n) =>
      work(n, {
        artistId: 'art_a',
        album: `Disco ${Math.ceil(n / 2)}`,
        year: 1960 + Math.ceil(n / 2) * 10,
      }),
    ),
    ...[7, 8, 9].map((n) => work(n, { artistId: 'art_b', album: `Álbum ${n}`, year: 1990 + n })),
    work(10, { artistId: 'art_c', year: 2005 }),
    work(11, { artistId: 'art_d', genre: 'rejected' }),
    { ...work(12, { artistId: 'art_e' }), mergedInto: 'wrk_1' },
  ];
}

describe('discografía ofrecida al modelo', () => {
  it('el orden no depende de escuchas ni del puesto dentro del artista (J-2, J-3)', () => {
    const plain = discography();
    const hit = plain.map((w, i) => withRecognition(w, i === 0 ? 10_000_000 : 10, i + 1));
    const reversed = plain.map((w, i) => withRecognition(w, i === 0 ? 1 : 10_000_000, 30 - i));
    const ids = (works: Work[]) =>
      catalogOptions(works, { seed: 'corrida', limit: 20 }).map((o) => o.workId);
    expect(ids(hit)).toEqual(ids(plain));
    expect(ids(reversed)).toEqual(ids(plain));
  });

  it('es determinista por corrida y cambia con otra semilla', () => {
    const works = discography();
    const a = catalogOptions(works, { seed: 'corrida-1', limit: 20 });
    expect(catalogOptions([...works].reverse(), { seed: 'corrida-1', limit: 20 })).toEqual(a);
    const others = ['corrida-2', 'corrida-3', 'corrida-4'].map((seed) =>
      catalogOptions(works, { seed, limit: 20 })
        .map((o) => o.workId)
        .join(),
    );
    expect(others.some((order) => order !== a.map((o) => o.workId).join())).toBe(true);
  });

  it('una obra por disco y época, repartida entre artistas; sin excluidas ni fusionadas', () => {
    const options = catalogOptions(discography(), { seed: 'corrida', limit: 20 });
    const ids = options.map((o) => o.workId);
    expect(ids).not.toContain('wrk_11');
    expect(ids).not.toContain('wrk_12');
    const albumsOfA = options.filter((o) => o.artist === 'Artista art_a').map((o) => o.album);
    expect(new Set(albumsOfA).size).toBe(albumsOfA.length);
    // Las primeras posiciones son una por artista.
    expect(new Set(options.slice(0, 3).map((o) => o.artist)).size).toBe(3);
    expect(options.find((o) => o.workId === 'wrk_10')).toMatchObject({ era: '2000s' });
  });

  it('respeta el límite y las exclusiones, y no lleva nada de Spotify', () => {
    const options = catalogOptions(discography(), {
      seed: 'corrida',
      limit: 2,
      exclude: new Set(['wrk_10']),
    });
    expect(options).toHaveLength(2);
    expect(options.map((o) => o.workId)).not.toContain('wrk_10');
    expect(() => assertSpotifyFree(options)).not.toThrow();
    for (const option of options) {
      expect(Object.keys(option).sort()).toEqual(
        expect.arrayContaining(['artist', 'era', 'title', 'workId']),
      );
      expect(option).not.toHaveProperty('listens');
    }
  });
});

import type { Artist, Recording, Work } from '../../../../src/catalog/types.ts';
import { MB_PERSON, MB_RECORDING, MB_RELEASE_GROUP, MB_WORK } from './source-fakes.ts';

const AT = '2026-12-01T00:00:00.000Z';
const sourced = <T>(value: T) =>
  ({ value, source: 'musicbrainz', retrievedAt: AT, confidence: 'high' }) as const;

export function catalogArtist(overrides: Partial<Artist> & { id: string }): Artist {
  return {
    name: sourced('Artista de prueba'),
    mbid: sourced(MB_PERSON),
    relations: [],
    version: 1,
    ...overrides,
  };
}

export function catalogWork(
  overrides: Partial<Work> & { id: string },
  recording: Partial<Recording> = {},
): Work {
  const rec: Recording = {
    id: 'rec_1',
    mbid: sourced(MB_RECORDING),
    title: 'Canción de prueba',
    artistId: overrides.artistIds?.[0] ?? 'art_a',
    credit: 'Artista de prueba',
    type: 'studio',
    isrcs: [],
    album: sourced('Álbum de prueba'),
    year: sourced(1991),
    observed: { album: 'Álbum de prueba', year: 1991, releaseGroupMbid: MB_RELEASE_GROUP },
    ...recording,
  };
  return {
    title: sourced('Canción de prueba'),
    artistIds: ['art_a'],
    credit: sourced('Artista de prueba'),
    mbWorkId: sourced(MB_WORK),
    identity: 'linked',
    recordings: [rec],
    preferredRecordingId: rec.id,
    genreSignals: [],
    genre: sourced('accepted'),
    recognition: {},
    verification: 'verified',
    confidence: 'high',
    cases: [],
    log: [],
    version: 1,
    ...overrides,
  };
}

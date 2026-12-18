import { describe, expect, it } from 'vitest';
import type { ContextEphemeris } from '../../../src/curator/context.ts';
import {
  buildFactSheet,
  ephemeridesFor,
  unknownFactRefs,
} from '../../../src/curator/notes/fact-sheet.ts';
import { assertSpotifyFree } from '../../../src/curator/spotify-guard.ts';
import { artist, work } from '../../support/editorial.ts';
import type { Work } from '../../../src/catalog/types.ts';

const DATE = '2027-02-10';

const song = (w: Work) => ({
  work: w,
  recording: w.recordings[0]!,
  artist: artist(w.artistIds[0]!),
});

const eph = (extra: Partial<ContextEphemeris> = {}): ContextEphemeris => ({
  ephemerisId: 'eph_aaaaaaaaaaaaaaaa',
  date: DATE,
  kind: 'album-anniversary',
  label: 'Aniversario de Disco 1',
  year: 1997,
  anniversary: 30,
  mourning: false,
  workIds: ['wrk_1'],
  artistIds: [],
  ...extra,
});

describe('ficha de hechos', () => {
  it('reúne título, artista, álbum, año y reconocimiento con su procedencia', () => {
    const sheet = buildFactSheet(song(work(1)), DATE);
    expect(sheet.workId).toBe('wrk_1');
    expect(sheet.recordingId).toBe('rec_1');
    expect(sheet.facts).toEqual([
      { id: 'title', field: 'title', value: 'Tema 1', source: 'editorial', confidence: 'high' },
      {
        id: 'artist',
        field: 'artist',
        value: 'Artista art_1',
        source: 'editorial',
        confidence: 'high',
      },
      { id: 'album', field: 'album', value: 'Disco 1', source: 'editorial', confidence: 'high' },
      { id: 'year', field: 'year', value: 1990, source: 'editorial', confidence: 'high' },
      {
        id: 'recognition.listens',
        field: 'recognition.listens',
        value: 100,
        source: 'editorial',
        confidence: 'high',
      },
    ]);
  });

  it('lo de confianza baja no entra: no se puede citar', () => {
    const w = work(1);
    w.recordings[0]!.year = { ...w.recordings[0]!.year!, confidence: 'low' };
    const ids = buildFactSheet(song(w), DATE).facts.map((f) => f.id);
    expect(ids).not.toContain('year');
    expect(ids).toContain('album');
  });

  it('un álbum ausente no se completa por suposición (I-10)', () => {
    const ids = buildFactSheet(song(work(1, { album: null })), DATE).facts.map((f) => f.id);
    expect(ids).not.toContain('album');
  });

  it('los géneros específicos solo entran si la canción está admitida', () => {
    const w = work(1);
    w.genreSignals = [
      { name: 'britpop', scope: 'specific', source: 'musicbrainz' },
      { name: 'rock', scope: 'artist', source: 'musicbrainz' },
      { name: 'britpop', scope: 'specific', source: 'wikidata' },
    ];
    expect(buildFactSheet(song(w), DATE).facts.filter((f) => f.field === 'genre')).toEqual([
      {
        id: 'genre.1',
        field: 'genre',
        value: 'britpop',
        source: 'musicbrainz',
        confidence: 'high',
      },
    ]);
    const review = work(1, { genre: 'review' });
    review.genreSignals = w.genreSignals;
    expect(buildFactSheet(song(review), DATE).facts.some((f) => f.field === 'genre')).toBe(false);
  });

  it('solo entran las efemérides verificadas de esa fecha relacionadas con la obra o el artista', () => {
    const list = [
      eph(),
      eph({ ephemerisId: 'eph_bbbbbbbbbbbbbbbb', date: '2027-02-11' }),
      eph({ ephemerisId: 'eph_cccccccccccccccc', workIds: ['wrk_9'] }),
      eph({
        ephemerisId: 'eph_dddddddddddddddd',
        workIds: [],
        artistIds: ['art_1'],
        kind: 'death',
        mourning: true,
        anniversary: undefined,
      }),
    ];
    const s = song(work(1));
    expect(ephemeridesFor(s, DATE, list).map((e) => e.ephemerisId)).toEqual([
      'eph_aaaaaaaaaaaaaaaa',
      'eph_dddddddddddddddd',
    ]);
    const facts = buildFactSheet(s, DATE, list).facts.filter((f) => f.source === 'ephemeris');
    expect(facts.map((f) => [f.id, f.field, f.value])).toEqual([
      ['eph.eph_aaaaaaaaaaaaaaaa', 'ephemeris', 'Aniversario de Disco 1'],
      ['eph.eph_aaaaaaaaaaaaaaaa.year', 'ephemeris.year', 1997],
      ['eph.eph_aaaaaaaaaaaaaaaa.anniversary', 'ephemeris.anniversary', 30],
      ['eph.eph_dddddddddddddddd', 'ephemeris.mourning', 'Aniversario de Disco 1'],
      ['eph.eph_dddddddddddddddd.year', 'ephemeris.year', 1997],
    ]);
    expect(facts.every((f) => f.reference?.startsWith('eph_'))).toBe(true);
  });

  it('S-1 y K-2: la ficha no lleva nada de Spotify', () => {
    expect(() => assertSpotifyFree(buildFactSheet(song(work(1)), DATE, [eph()]))).not.toThrow();
  });

  it('unknownFactRefs devuelve los citados que la ficha no tiene', () => {
    const sheet = buildFactSheet(song(work(1)), DATE);
    expect(unknownFactRefs(sheet, ['title', 'award', 'award', 'year'])).toEqual(['award']);
  });
});

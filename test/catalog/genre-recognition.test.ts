import { describe, expect, it } from 'vitest';
import { classifyGenre } from '../../src/catalog/genre.ts';
import { recognitionLevel } from '../../src/catalog/recognition.ts';
import type { GenreSignal } from '../../src/catalog/types.ts';

const song = (...names: string[]): GenreSignal[] =>
  names.map((name) => ({ name, scope: 'specific', source: 'musicbrainz' }));
const artist = (...names: string[]): GenreSignal[] =>
  names.map((name) => ({ name, scope: 'artist', source: 'musicbrainz' }));

describe('género (casos G)', () => {
  it.each([
    ['pop', 'latin pop'],
    ['nu metal', 'rap rock'],
    ['pop'],
    ['latin rock'],
    ['soundtrack'],
    ['k-pop'],
    ['folk rock'],
    ['disco'],
  ])('G-1: señales admitidas %s', (...tags) => {
    expect(classifyGenre(song(...tags))).toBe('accepted');
  });
  it('G-2 y G-3: solo señales excluidas, se rechaza', () => {
    expect(classifyGenre(song('cumbia'))).toBe('rejected');
    expect(classifyGenre(song('latin trap', 'reggaeton', 'gangsta rap'))).toBe('rejected');
  });
  it('G-4: fusión con base admitida', () => {
    expect(classifyGenre(song('rock', 'rap rock'))).toBe('accepted');
  });
  it('G-5 y G-6: el género del artista no decide', () => {
    expect(classifyGenre(artist('hip hop'))).toBe('review');
    expect(classifyGenre(artist('rock'))).toBe('review');
    expect(classifyGenre([])).toBe('review');
  });
  it('G-7: mezcla de admitidas y excluidas, revisión', () => {
    expect(classifyGenre(song('latin pop', 'reggaeton'))).toBe('review');
  });
});

describe('reconocimiento (casos R)', () => {
  it('R-1: permanencia y Wikidata bastan', () => {
    expect(recognitionLevel({ permanence: true, documented: true })).toBe('consolidated');
  });
  it('R-2: un one-hit wonder cuenta por su peso y su huella', () => {
    expect(recognitionLevel({ weightInArtist: true, documented: true })).toBe('consolidated');
  });
  it('R-3: un clásico regional sin escuchas es referencia, no se descarta', () => {
    expect(recognitionLevel({ genreReference: true, editorial: true })).toBe('genre-reference');
  });
  it('R-4: sin evidencia suficiente', () => {
    expect(recognitionLevel({ weightInArtist: false })).toBe('insufficient');
    expect(recognitionLevel({ genreReference: true })).toBe('insufficient');
  });
});

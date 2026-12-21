import { describe, expect, it } from 'vitest';
import { coreTitle, normalizeArtist } from '../../src/spotify/matching.ts';

describe('coreTitle / normalizeArtist', () => {
  it.each([
    ['Blue Monday - 2015 Remaster', 'blue monday'],
    ['Blue Monday (Remastered 2011)', 'blue monday'],
    ['Blue Monday - Single Version', 'blue monday'],
    ['Blue Monday (Mono)', 'blue monday'],
    ['Blue Monday - 12" Version', 'blue monday 12 version'],
    ['Canción Ñandú', 'cancion nandu'],
  ])('%s → %s', (title, expected) => {
    expect(coreTitle(title)).toBe(expected);
  });

  it('ignora el artículo inicial del artista', () => {
    expect(normalizeArtist('The Beatles')).toBe(normalizeArtist('Beatles'));
  });
});

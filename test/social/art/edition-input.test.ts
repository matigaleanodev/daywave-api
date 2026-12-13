import { describe, expect, it } from 'vitest';
import { socialArtInputOf } from '../../../src/social/art/edition-input.ts';
import type { SocialEdition } from '../../../src/social/types.ts';

const base: SocialEdition = {
  key: '2027-01-01',
  kind: 'daily',
  editionDate: '2027-01-01',
  folio: '001',
  title: 'Under the Bridge',
  artist: 'Red Hot Chili Peppers',
  album: 'Blood Sugar Sex Magik',
  releaseYear: 1991,
  note: 'A note long enough to be a valid English editorial note for the edition.',
  permalink: 'https://daywave.matiasgaleano.dev/en/tracks/2027-01-01',
};
const song = {
  title: 'Under the Bridge',
  artist: 'Red Hot Chili Peppers',
  album: 'Blood Sugar Sex Magik',
  releaseYear: 1991,
};

describe('socialArtInputOf', () => {
  it('diaria y extraordinaria usan la fecha editorial', () => {
    expect(socialArtInputOf(base)).toEqual({ kind: 'daily', date: '2027-01-01', ...song });
    expect(socialArtInputOf({ ...base, kind: 'extra', editionDate: '2027-01-08' })).toEqual({
      kind: 'extra',
      date: '2027-01-08',
      ...song,
    });
  });

  it('la prueba de prelanzamiento ensaya el formato pedido sin usar su fecha', () => {
    const pre: SocialEdition = {
      ...base,
      key: 'pre_001',
      kind: 'prelaunch',
      editionDate: '2026-12-20',
      prelaunch: { format: 'daily', label: 'Prelaunch test' },
    };
    expect(socialArtInputOf(pre)).toEqual({ kind: 'prelaunch-daily-test', ...song });
    expect(socialArtInputOf({ ...pre, prelaunch: { format: 'extra', label: 'x' } })).toEqual({
      kind: 'prelaunch-extra-test',
      ...song,
    });
    expect(() => socialArtInputOf({ ...pre, prelaunch: undefined })).toThrow();
  });
});

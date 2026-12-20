import { describe, expect, it } from 'vitest';
import { parseTrackInput } from '../../src/tracks/track-input.ts';
import { DESCRIPTION } from '../support/music.ts';
import { expectNoSpotify, fakeSpotifyId, fakeSpotifyUrl } from '../support/spotify-free.ts';

const NOW = new Date('2026-11-21T13:00:00Z');

const valid = () => ({
  date: '2027-01-01',
  title: 'Song',
  artist: 'Artist',
  album: 'Album',
  releaseYear: 1991,
  selectionCriterion: 'manual',
  description: DESCRIPTION,
});

describe('parseTrackInput', () => {
  it('arma la entidad solo con datos propios y fija createdAt', () => {
    const result = parseTrackInput(valid(), NOW);
    expect(result).toEqual({
      ok: true,
      track: { ...valid(), createdAt: '2026-11-21T13:00:00.000Z' },
    });
    expectNoSpotify(result);
  });

  it('recorta espacios', () => {
    const result = parseTrackInput(
      { ...valid(), title: '  Song  ', description: `  ${DESCRIPTION}  ` },
      NOW,
    );
    expect(result.ok && result.track).toMatchObject({ title: 'Song', description: DESCRIPTION });
  });

  it.each([
    ['spotifyTrackId', fakeSpotifyId(1)],
    ['spotifyUrl', fakeSpotifyUrl(1)],
    ['spotifyArtistId', fakeSpotifyId(2)],
    ['coverUrl', 'https://i.scdn.co/image/synthetic'],
  ])('rechaza %s citando la política de cero persistencia', (field, value) => {
    const result = parseTrackInput({ ...valid(), [field]: value }, NOW);
    expect(result).toEqual({
      ok: false,
      errors: [expect.stringMatching(new RegExp(`^${field}: .*zero Spotify persistence policy`))],
    });
  });

  it('conserva la nota en inglés como un campo independiente', () => {
    const descriptionEn = 'We chose this song for its patient, unhurried rhythm.';
    const result = parseTrackInput({ ...valid(), descriptionEn }, NOW);
    expect(result.ok && result.track).toMatchObject({ description: DESCRIPTION, descriptionEn });
  });

  it('aplica las reglas editoriales a la nota en inglés', () => {
    const result = parseTrackInput({ ...valid(), descriptionEn: 'Short.' }, NOW);
    expect(result.ok ? [] : result.errors).toEqual([expect.stringMatching(/^descriptionEn: /)]);
    expect(result.ok ? [] : result.errors).not.toContain('descriptionEn: unknown field');
  });

  it('rechaza createdAt recibido: lo decide el sistema', () => {
    const result = parseTrackInput({ ...valid(), createdAt: '2020-01-01T00:00:00Z' }, NOW);
    expect(result).toEqual({ ok: false, errors: ['createdAt: unknown field'] });
  });

  it.each([
    ['falta un campo obligatorio', { ...valid(), title: undefined }, 'title: required'],
    ['texto vacío', { ...valid(), artist: '  ' }, 'artist: must be a non-empty string'],
    ['texto con otro tipo', { ...valid(), album: 7 }, 'album: must be a non-empty string'],
    ['fecha con formato inválido', { ...valid(), date: '1/1/2027' }, /^date: must be a valid/],
    ['fecha inexistente', { ...valid(), date: '2027-02-30' }, /^date: must be a valid/],
    ['fecha previa al lanzamiento', { ...valid(), date: '2026-12-31' }, /publication start/],
    ['año no entero', { ...valid(), releaseYear: 1991.5 }, /^releaseYear/],
    ['año como texto', { ...valid(), releaseYear: '1991' }, /^releaseYear/],
    ['año demasiado futuro', { ...valid(), releaseYear: 2028 }, /^releaseYear/],
    ['sin descripción', { ...valid(), description: undefined }, /^description/],
    ['descripción corta', { ...valid(), description: 'Muy corta.' }, /^description/],
    [
      'descripción con comillas',
      { ...valid(), description: `${DESCRIPTION} "cita"` },
      /^description/,
    ],
    [
      'descripción con URL',
      { ...valid(), description: `${DESCRIPTION} https://x.example` },
      /^description/,
    ],
    ['campo desconocido', { ...valid(), mood: 'x' }, 'mood: unknown field'],
  ])('rechaza: %s', (_name, input, expected) => {
    const result = parseTrackInput(input, NOW);
    expect(result.ok).toBe(false);
    const errors = result.ok ? [] : result.errors;
    expect(
      errors.some((error) =>
        typeof expected === 'string' ? error === expected : expected.test(error),
      ),
    ).toBe(true);
  });

  it('informa todos los errores juntos', () => {
    const result = parseTrackInput({ date: 'x' }, NOW);
    expect(result.ok ? [] : result.errors.length).toBeGreaterThan(5);
  });

  it.each([null, [], 'texto', 3])('rechaza una entrada que no es un objeto: %j', (input) => {
    expect(parseTrackInput(input, NOW)).toEqual({
      ok: false,
      errors: ['input must be a JSON object'],
    });
  });
});

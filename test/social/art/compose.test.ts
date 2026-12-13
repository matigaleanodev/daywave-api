import { describe, expect, it } from 'vitest';
import { composeSocialArt, type ArtTools } from '../../../src/social/art/compose.ts';
import type { SocialArtInput } from '../../../src/social/art/types.ts';

// Medio cuerpo por carácter más el tracking; cubre todo salvo CJK.
const tools: ArtTools = {
  measure: (text, _family, size, letterSpacing = 0) =>
    [...text].length * (size * 0.5 + letterSpacing),
  covers: (text) => !/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u.test(text),
};

const song = {
  title: 'Under the Bridge',
  artist: 'Red Hot Chili Peppers',
  album: 'Blood Sugar Sex Magik',
  releaseYear: 1991,
};

const daily: SocialArtInput = { kind: 'daily', date: '2027-01-01', ...song };

describe('composeSocialArt', () => {
  it('compone la diaria con folio, antetítulo, fecha, canción y vinilo de la edición', () => {
    const art = composeSocialArt(daily, tools);
    expect(art.svg).toMatch(/^<svg [^>]*width="1080" height="1350"/);
    expect(art.svg).toContain('>001<');
    expect(art.svg).toContain('>DAILY EDITION<');
    expect(art.svg).toContain('>JANUARY 1, 2027<');
    expect(art.svg).toContain('>Under the Bridge<');
    expect(art.svg).toContain('>Red Hot Chili Peppers<');
    expect(art.svg).toContain('>Blood Sugar Sex Magik · 1991<');
    expect(art.svg).toContain('DAYWAVE · EDITION 001 · JANUARY 1, 2027 ·');
    expect(art.svg).toContain('>One day. One song. One world.<');
    expect(art.svg).toContain('>daywave.matiasgaleano.dev<');
    expect(art.degraded).toBeUndefined();
  });

  it('no incrusta imágenes externas: nada de portadas de Spotify', () => {
    const art = composeSocialArt(daily, tools);
    expect(art.svg).not.toMatch(/<image|href="http|scdn|spotify/i);
  });

  it('el folio sale del día del año y se omite fuera de 2027, como en la web', () => {
    expect(composeSocialArt({ ...daily, date: '2027-12-31' }, tools).svg).toContain('>365<');
    const other = composeSocialArt({ ...daily, date: '2028-02-01' }, tools).svg;
    expect(other).not.toContain('EDITION 0');
    expect(other).toContain('DAYWAVE · FEBRUARY 1, 2028 ·');
    expect(other).toContain('>2028<');
  });

  it('la extraordinaria no tiene número y se identifica como Special edition', () => {
    const art = composeSocialArt({ kind: 'extra', date: '2027-01-08', ...song }, tools).svg;
    expect(art).toContain('>SPECIAL EDITION<');
    expect(art).toContain('>JANUARY 8, 2027<');
    expect(art).toContain('>EXTRA<');
    expect(art).toContain('DAYWAVE · SPECIAL EDITION · JANUARY 8, 2027 ·');
    expect(art).not.toContain('>008<');
    expect(art).not.toContain('DAILY EDITION');
  });

  it('la prueba con formato diario se marca como prelanzamiento y no usa número ni fecha reales', () => {
    const art = composeSocialArt({ kind: 'prelaunch-daily-test', ...song }, tools).svg;
    expect(art).toContain('>PRELAUNCH TEST<');
    expect(art).toContain('>LAUNCHING JANUARY 1, 2027<');
    expect(art).toContain('>000<');
    expect(art).toContain('DAYWAVE · PRELAUNCH TEST · LAUNCHING JANUARY 1, 2027 ·');
    expect(art).not.toMatch(/>00[1-9]<|DAILY EDITION|EDITION 0/);
  });

  it('la prueba con formato extraordinario se marca como prelanzamiento', () => {
    const art = composeSocialArt({ kind: 'prelaunch-extra-test', ...song }, tools).svg;
    expect(art).toContain('>PRELAUNCH TEST<');
    expect(art).toContain('>SPECIAL EDITION FORMAT · LAUNCHING JANUARY 1, 2027<');
    expect(art).toContain('>EXTRA<');
    expect(art).toContain('DAYWAVE · PRELAUNCH TEST · SPECIAL EDITION FORMAT ·');
    expect(art).not.toMatch(/>\d{3}<|DAILY EDITION/);
  });

  it('el anuncio de prelanzamiento reproduce la portada editorial en inglés', () => {
    const art = composeSocialArt({ kind: 'prelaunch' }, tools).svg;
    expect(art).toContain('>LAUNCHING JANUARY 1, 2027<');
    expect(art).toContain('>One song<');
    expect(art).toContain('>shared<');
    expect(art).toContain('>every day.<');
    expect(art).toContain('DAYWAVE · EDITION 001 · JANUARY 1, 2027 ·');
  });

  it('escapa los caracteres especiales de XML', () => {
    const art = composeSocialArt(
      { ...daily, title: 'Rock & Roll <3', artist: 'AC/DC "Live"' },
      tools,
    );
    expect(art.svg).toContain('>Rock &amp; Roll &lt;3<');
    expect(art.svg).toContain('AC/DC &quot;Live&quot;');
  });

  it('un título largo se achica y se reparte en líneas sin recortarse', () => {
    const short = composeSocialArt(daily, tools);
    const title =
      'Break On Through (To the Other Side) and Then Some More Words to Make It Very Long';
    const long = composeSocialArt({ ...daily, title }, tools);
    expect(long.degraded).toBeUndefined();
    expect(long.titleSize).toBeLessThan(short.titleSize!);
    expect(long.titleLines.join(' ')).toBe(title);
  });

  it('sin glifos para el título, el arte sale sin los nombres y lo avisa', () => {
    const art = composeSocialArt({ ...daily, title: '真夜中のドア〜stay with me' }, tools);
    expect(art.degraded).toBe('glyph-coverage');
    expect(art.svg).not.toContain('真');
    expect(art.svg).not.toContain('Red Hot Chili Peppers');
    expect(art.svg).toContain('>001<');
  });

  it('un texto imposible de acomodar también sale sin nombres en vez de desbordar', () => {
    const art = composeSocialArt({ ...daily, title: 'Word '.repeat(80).trim() }, tools);
    expect(art.degraded).toBe('text-length');
    expect(art.svg).not.toContain('Word Word');
  });

  it('rechaza datos incompletos o fechas inválidas', () => {
    expect(() => composeSocialArt({ ...daily, title: '  ' }, tools)).toThrow();
    expect(() => composeSocialArt({ ...daily, date: '2027-02-30' }, tools)).toThrow();
    expect(() => composeSocialArt({ ...daily, releaseYear: 0 }, tools)).toThrow();
  });
});

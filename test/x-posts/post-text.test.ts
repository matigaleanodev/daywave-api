import { describe, expect, it } from 'vitest';
import {
  X_POST_MAX_WEIGHT,
  X_URL_WEIGHT,
  buildHashtags,
  composeXPost,
  toHashtag,
  xWeightedLength,
  type XPostSource,
} from '../../src/x-posts/post-text.ts';

const SLIDE_AWAY: XPostSource = {
  title: 'Slide Away',
  artist: 'Oasis',
  album: 'Definitely Maybe',
  releaseYear: 1994,
  note: 'Chosen for the way it builds: a love song that keeps rising until the guitars and the vocal fill every corner of the room.',
};
const URL = 'https://daywave.matiasgaleano.dev/tracks/2027-03-04';
const HEADER = 'Slide Away · Oasis (1994)';
const TAGS = '#Oasis #DefinitelyMaybe #SlideAway';

/** Peso fijo del post con una nota vacía: encabezado, saltos de línea, hashtags y URL. */
const FIXED_WEIGHT = HEADER.length + 2 + 2 + TAGS.length + 1 + X_URL_WEIGHT;

describe('toHashtag', () => {
  it.each([
    ['Oasis', '#Oasis'],
    ['Definitely Maybe', '#DefinitelyMaybe'],
    ['Slide Away', '#SlideAway'],
    ['The Weeknd', '#TheWeeknd'],
    ['Hey Ya!', '#HeyYa'],
    ["Don't Stop Me Now", '#DontStopMeNow'],
    ['Don’t Look Back in Anger', '#DontLookBackInAnger'],
    ['AC/DC', '#ACDC'],
    ['blink-182', '#Blink182'],
    ['Earth, Wind & Fire', '#EarthWindFire'],
    ['Café Tacvba', '#CaféTacvba'],
    ['Björk', '#Björk'],
    ['OutKast', '#OutKast'],
    ['  rolling   in the deep ', '#RollingInTheDeep'],
  ])('%s → %s', (value, expected) => {
    expect(toHashtag(value)).toBe(expected);
  });

  it('quita sufijos de versión al final', () => {
    expect(toHashtag('Slide Away - Remastered')).toBe('#SlideAway');
    expect(toHashtag('Definitely Maybe (Remastered)')).toBe('#DefinitelyMaybe');
    expect(toHashtag('Hey Jude [2015 Mix] (Mono)')).toBe('#HeyJude');
  });

  it('conserva los paréntesis que no están al final', () => {
    expect(toHashtag("(What's the Story) Morning Glory?")).toBe('#WhatsTheStoryMorningGlory');
  });

  it('usa el texto completo si quitar el sufijo lo dejaría vacío', () => {
    expect(toHashtag('(Untitled)')).toBe('#Untitled');
  });

  it.each(['1989', '21', '!!!', '   ', ''])('descarta "%s" (sin letras)', (value) => {
    expect(toHashtag(value)).toBeUndefined();
  });
});

describe('buildHashtags', () => {
  it('ordena artista, álbum y canción', () => {
    expect(buildHashtags(SLIDE_AWAY)).toEqual(['#Oasis', '#DefinitelyMaybe', '#SlideAway']);
  });

  it('elimina duplicados sin distinguir mayúsculas y conserva el primero', () => {
    expect(buildHashtags({ artist: 'Weezer', album: 'weezer', title: 'Buddy Holly' })).toEqual([
      '#Weezer',
      '#BuddyHolly',
    ]);
    expect(
      buildHashtags({ artist: 'Michael Jackson', album: 'Thriller', title: 'Thriller' }),
    ).toEqual(['#MichaelJackson', '#Thriller']);
  });

  it('omite hashtags vacíos', () => {
    expect(buildHashtags({ artist: 'Adele', album: '21', title: 'Rolling in the Deep' })).toEqual([
      '#Adele',
      '#RollingInTheDeep',
    ]);
  });
});

describe('xWeightedLength', () => {
  it('cuenta acentos, eñe y · como un carácter', () => {
    expect(xWeightedLength('canción · año')).toBe(13);
  });

  it('cuenta como dos los caracteres fuera de los rangos latinos', () => {
    expect(xWeightedLength('東京')).toBe(4);
  });

  it('cuenta cada URL como 23', () => {
    expect(xWeightedLength(`see ${URL}`, [URL])).toBe(4 + X_URL_WEIGHT);
  });
});

describe('composeXPost', () => {
  it('arma el formato definitivo: encabezado, nota completa, hashtags y enlace al final', () => {
    expect(composeXPost(SLIDE_AWAY, URL)).toEqual({
      ok: true,
      text: [HEADER, '', SLIDE_AWAY.note, '', TAGS, URL].join('\n'),
      hashtags: ['#Oasis', '#DefinitelyMaybe', '#SlideAway'],
      weight: FIXED_WEIGHT + SLIDE_AWAY.note!.length,
    });
  });

  it('acepta un post que ocupa exactamente el límite', () => {
    const description = 'a'.repeat(X_POST_MAX_WEIGHT - FIXED_WEIGHT);
    expect(composeXPost({ ...SLIDE_AWAY, note: description }, URL)).toMatchObject({
      ok: true,
      weight: X_POST_MAX_WEIGHT,
    });
  });

  it('no recorta nada: si no entra, devuelve el texto completo con su peso y TOO_LONG', () => {
    const description = 'a'.repeat(X_POST_MAX_WEIGHT - FIXED_WEIGHT + 1);
    expect(composeXPost({ ...SLIDE_AWAY, note: description }, URL)).toEqual({
      ok: false,
      reason: 'TOO_LONG',
      text: [HEADER, '', description, '', TAGS, URL].join('\n'),
      hashtags: ['#Oasis', '#DefinitelyMaybe', '#SlideAway'],
      weight: X_POST_MAX_WEIGHT + 1,
    });
  });

  it('pesa como dos cada carácter japonés de la nota y del título', () => {
    const title = 'あの夏へ';
    const result = composeXPost({ ...SLIDE_AWAY, title, note: 'a'.repeat(40) }, URL);
    const header = `${title} · Oasis (1994)`;
    const tags = '#Oasis #DefinitelyMaybe #あの夏へ';
    expect(result).toMatchObject({
      ok: true,
      weight: header.length + 4 + 2 + 2 + 40 + tags.length + 4 + 1 + X_URL_WEIGHT,
    });
  });

  it('acepta títulos y artistas largos mientras el total entre', () => {
    const long = {
      ...SLIDE_AWAY,
      title: 'Running Up That Hill (A Deal with God)',
      artist: 'Indio Solari y Los Fundamentalistas del Aire Acondicionado',
      note: 'A short note about the song that fits.',
    };
    const result = composeXPost(long, URL);
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.text).toContain(
      '#IndioSolariYLosFundamentalistasDelAireAcondicionado',
    );
  });

  it('es determinista: la misma entrada produce el mismo texto', () => {
    expect(composeXPost(SLIDE_AWAY, URL)).toEqual(composeXPost({ ...SLIDE_AWAY }, URL));
  });

  it.each(['example.com', 'https://example.com/a'])(
    'rechaza enlaces adicionales en los metadatos: %s',
    (title) => {
      expect(composeXPost({ ...SLIDE_AWAY, title, note: 'a'.repeat(199) }, URL)).toEqual({
        ok: false,
        reason: 'ADDITIONAL_URL',
      });
    },
  );

  it('conserva el punto japonés en títulos que no son enlaces', () => {
    expect(composeXPost({ ...SLIDE_AWAY, title: '愛。音楽' }, URL)).toMatchObject({
      ok: true,
      text: expect.stringContaining('愛。音楽'),
    });
  });

  it.each(['café.com', 'cafe\u0301.com', 'cafe\u0301\u0323.com', 'example.भारत'])(
    'rechaza el dominio Unicode %s en la nota',
    (domain) => {
      expect(composeXPost({ ...SLIDE_AWAY, note: 'Visit ' + domain }, URL)).toEqual({
        ok: false,
        reason: 'ADDITIONAL_URL',
      });
    },
  );

  it('rechaza un dominio punycode sin protocolo en la nota', () => {
    expect(composeXPost({ ...SLIDE_AWAY, note: 'Listen at example.xn--p1ai' }, URL)).toEqual({
      ok: false,
      reason: 'ADDITIONAL_URL',
    });
  });

  it('rechaza emojis sin editar el texto aunque el post entre en el límite', () => {
    expect(composeXPost({ ...SLIDE_AWAY, note: `${SLIDE_AWAY.note} ❤️` }, URL)).toEqual({
      ok: false,
      reason: 'EMOJI_NOT_ALLOWED',
    });
  });

  it.each(['1994', 'Oasis', 'oasis'])(
    'quita el hashtag del álbum %s cuando no aporta uno propio, sin bloquear el post',
    (album) => {
      const result = composeXPost({ ...SLIDE_AWAY, album }, URL);
      expect(result).toMatchObject({ ok: true, hashtags: ['#Oasis', '#SlideAway'] });
      expect(result.ok && result.text).toContain('\n#Oasis #SlideAway\n');
    },
  );

  it('omite la línea de hashtags si ningún dato aporta uno', () => {
    const result = composeXPost(
      { title: '1979', artist: '2814', album: '1999', releaseYear: 1999, note: 'a'.repeat(40) },
      URL,
    );
    expect(result).toEqual({
      ok: true,
      text: ['1979 · 2814 (1999)', '', 'a'.repeat(40), '', URL].join('\n'),
      hashtags: [],
      weight: 18 + 2 + 40 + 2 + X_URL_WEIGHT,
    });
  });

  it.each([
    ['sin nota', { note: undefined }],
    ['nota vacía', { note: '   ' }],
    ['sin título', { title: ' ' }],
    ['sin artista', { artist: '' }],
    ['sin álbum', { album: '' }],
    ['año inválido', { releaseYear: 0 }],
  ])('rechaza una canción incompleta (%s)', (_label, patch) => {
    expect(composeXPost({ ...SLIDE_AWAY, ...patch }, URL)).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRACK',
    });
  });

  it('exige un enlace HTTPS a una edición', () => {
    expect(() =>
      composeXPost(SLIDE_AWAY, 'http://daywave.matiasgaleano.dev/tracks/2027-03-04'),
    ).toThrow();
    expect(() => composeXPost(SLIDE_AWAY, 'https://daywave.matiasgaleano.dev/')).toThrow();
  });
});

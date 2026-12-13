import { describe, expect, it } from 'vitest';
import type { SocialEdition } from '../../../src/social/types.ts';
import {
  composeSocialAltText,
  composeSocialText,
  INSTAGRAM_CAPTION_MAX,
  THREADS_TEXT_MAX,
} from '../../../src/social/text/captions.ts';

const note =
  "It was a poem in Anthony Kiedis's notebook before it was a song, about loneliness and the struggle of staying clean. Rick Rubin found it and nudged him to show it to the band, who turned their volume down and reached number two in the US.";

const daily: SocialEdition = {
  key: '2027-01-01',
  kind: 'daily',
  editionDate: '2027-01-01',
  folio: '001',
  title: 'Under the Bridge',
  artist: 'Red Hot Chili Peppers',
  album: 'Blood Sugar Sex Magik',
  releaseYear: 1991,
  note,
  permalink: 'https://daywave.matiasgaleano.dev/en/tracks/2027-01-01',
};

const extra: SocialEdition = {
  ...daily,
  key: '2027-01-08#ext_abcdefABCDEF',
  kind: 'extra',
  editionDate: '2027-01-08',
  folio: undefined,
  permalink: 'https://daywave.matiasgaleano.dev/en/extras/2027-01-08/ext_abcdefABCDEF',
};

const prelaunch: SocialEdition = {
  ...daily,
  key: 'pre_001',
  kind: 'prelaunch',
  editionDate: '2026-12-20',
  folio: undefined,
  permalink: 'https://daywave.matiasgaleano.dev/en',
  prelaunch: { format: 'daily', label: 'Prelaunch test' },
};

const lines = (text: string) => text.split('\n');

describe('composeSocialText', () => {
  it('conserva los nombres originales y añade la romanización al texto y los temas', () => {
    const edition = {
      key: 'pre_romanized',
      kind: 'prelaunch' as const,
      editionDate: '2026-12-13' as const,
      title: '真夜中のドア〜stay with me',
      artist: '松原みき',
      album: 'Pocket Park',
      releaseYear: 1979,
      note: 'Listen for how the backing voices answer the chorus.',
      permalink: 'https://daywave.matiasgaleano.dev/en#prelaunch-romanized',
      romanized: { title: 'Mayonaka no Door', artist: 'Miki Matsubara' },
    };
    const instagram = composeSocialText('instagram', edition);
    const threads = composeSocialText('threads', edition);
    expect(instagram).toMatchObject({
      ok: true,
      text: expect.stringContaining(
        '真夜中のドア〜stay with me (Mayonaka no Door) · 松原みき (Miki Matsubara)',
      ),
    });
    expect(instagram.ok && instagram.text).toContain(
      '#松原みき #真夜中のドアStayWithMe #MikiMatsubara #MayonakaNoDoor',
    );
    expect(threads.ok && threads.text.split('\n').at(-1)).toBe('#MikiMatsubara');
  });

  it('Instagram: edición, canción, nota completa, enlace permanente y hashtags', () => {
    expect(composeSocialText('instagram', daily)).toEqual({
      ok: true,
      text: [
        'Daily edition 001 · January 1, 2027',
        '',
        'Under the Bridge · Red Hot Chili Peppers (1991)',
        '',
        note,
        '',
        'https://daywave.matiasgaleano.dev/en/tracks/2027-01-01',
        '',
        '#RedHotChiliPeppers #BloodSugarSexMagik #UnderTheBridge',
      ].join('\n'),
    });
  });

  it('Facebook usa el mismo texto que Instagram', () => {
    expect(composeSocialText('facebook', daily)).toEqual(composeSocialText('instagram', daily));
  });

  it('Threads lleva un solo tema, el del artista, y entra en 500 caracteres', () => {
    const result = composeSocialText('threads', daily);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(lines(result.text).at(-1)).toBe('#RedHotChiliPeppers');
    expect(result.text.match(/#/g)).toHaveLength(1);
    expect(result.text).toContain(`\n${daily.permalink}\n`);
    expect([...result.text].length).toBeLessThanOrEqual(THREADS_TEXT_MAX);
  });

  it('el tema de Threads se omite si supera 50 caracteres', () => {
    const result = composeSocialText('threads', { ...daily, artist: 'A b'.repeat(30) });
    expect(result.ok && result.text).not.toContain('#');
  });

  it('si Threads no entra, primero quita el tema y después la cabecera de la diaria; la nota nunca', () => {
    const fill = (target: number) => {
      const base = composeSocialText('threads', { ...daily, note: 'x' });
      const used = base.ok ? [...base.text].length - 1 : 0;
      return (
        'Word '
          .repeat(200)
          .slice(0, target - used)
          .trim() + '.'
      );
    };
    const noTag = composeSocialText('threads', { ...daily, note: fill(505) });
    expect(noTag.ok && noTag.text).not.toContain('#');
    expect(noTag.ok && lines(noTag.text)[0]).toBe('Daily edition 001 · January 1, 2027');

    const noHeader = composeSocialText('threads', { ...daily, note: fill(530) });
    expect(noHeader.ok && lines(noHeader.text)[0]).toBe(
      'Under the Bridge · Red Hot Chili Peppers (1991)',
    );

    expect(composeSocialText('threads', { ...daily, note: fill(600) })).toMatchObject({
      ok: false,
      reason: 'TOO_LONG',
    });
  });

  it('la extraordinaria conserva siempre su marca, también en Threads', () => {
    const result = composeSocialText('instagram', extra);
    expect(result.ok && lines(result.text)[0]).toBe('Special edition · January 8, 2027');
    expect(result.ok && result.text).toContain(extra.permalink);
    const long = composeSocialText('threads', { ...extra, note: 'Word '.repeat(80).trim() + '.' });
    expect(long).toMatchObject({ ok: false, reason: 'TOO_LONG' });
  });

  it('fuera de 2027 la diaria muestra solo la fecha, como la web', () => {
    const result = composeSocialText('facebook', { ...daily, editionDate: '2028-01-01' });
    expect(result.ok && lines(result.text)[0]).toBe('Daily edition · January 1, 2028');
  });

  it('la prueba de prelanzamiento se presenta como prueba, sin número ni fecha de edición', () => {
    for (const channel of ['instagram', 'facebook', 'threads'] as const) {
      const result = composeSocialText(channel, prelaunch);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(lines(result.text)[0]).toBe(
        'PREVIEW EDITION · 000 · daily edition. Daywave launches January 1, 2027.',
      );
      expect(result.text).toContain(prelaunch.permalink);
      expect(result.text).not.toMatch(/edition 0\d\d|December 20/i);
    }
    const asExtra = composeSocialText('instagram', {
      ...prelaunch,
      prelaunch: { format: 'extra', label: 'Prelaunch test' },
    });
    expect(asExtra.ok && lines(asExtra.text)[0]).toBe(
      'PREVIEW EDITION · 000 · special edition. Daywave launches January 1, 2027.',
    );
  });

  it('nunca recorta: un texto mayor al límite de Instagram devuelve TOO_LONG', () => {
    expect(INSTAGRAM_CAPTION_MAX).toBe(2200);
    expect(
      composeSocialText('instagram', { ...daily, note: 'Word '.repeat(450).trim() }),
    ).toMatchObject({ ok: false, reason: 'TOO_LONG' });
  });

  it('rechaza emojis, enlaces extra y datos incompletos', () => {
    expect(composeSocialText('instagram', { ...daily, note: `${note} 🎸` })).toEqual({
      ok: false,
      reason: 'EMOJI_NOT_ALLOWED',
    });
    expect(composeSocialText('threads', { ...daily, note: `${note} More at example.com` })).toEqual(
      { ok: false, reason: 'ADDITIONAL_URL' },
    );
    expect(composeSocialText('facebook', { ...daily, note: '  ' })).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRACK',
    });
    expect(composeSocialText('facebook', { ...daily, releaseYear: 0 })).toEqual({
      ok: false,
      reason: 'INCOMPLETE_TRACK',
    });
  });

  it('exige un enlace permanente de la web de Daywave', () => {
    expect(() =>
      composeSocialText('instagram', { ...daily, permalink: 'https://example.com/x' }),
    ).toThrow();
    expect(() =>
      composeSocialText('instagram', {
        ...daily,
        permalink: 'http://daywave.matiasgaleano.dev/en',
      }),
    ).toThrow();
  });
});

describe('composeSocialAltText', () => {
  it('describe la edición y la ilustración, sin depender de la portada', () => {
    expect(composeSocialAltText(daily)).toBe(
      'Daywave daily edition 001, January 1, 2027: Under the Bridge by Red Hot Chili Peppers, from Blood Sugar Sex Magik (1991). Illustration of a Daywave record sleeve with a vinyl record.',
    );
    expect(composeSocialAltText(extra)).toMatch(/^Daywave special edition, January 8, 2027: /);
    expect(composeSocialAltText(prelaunch)).toMatch(
      /^Daywave preview of the daily edition format: /,
    );
    expect(composeSocialAltText(daily).length).toBeLessThanOrEqual(1000);
  });
});

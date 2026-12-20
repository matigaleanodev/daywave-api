import { describe, expect, it, vi } from 'vitest';
import type { ExtraEdition } from '../../src/editorial/extra.ts';
import { dueEditions, editionPermalink } from '../../src/social/edition.ts';
import type { DailyTrack } from '../../src/tracks/types.ts';
import { preparedTrack } from '../support/music.ts';
import { NOTE_EN } from '../support/social.ts';
import { expectNoSpotify, fakeSpotifyId, fakeSpotifyUrl } from '../support/spotify-free.ts';

const EXTRA_ID = 'ext_AAAAAAAAAAAA';

function extra(editionDate: string, publishAt: string, id = EXTRA_ID): ExtraEdition {
  return {
    ...preparedTrack(editionDate, 99),
    pk: 'EXTRA',
    date: `${editionDate}#${id}`,
    version: 1,
    id,
    editionDate,
    publishAt,
    description: 'Una nota extraordinaria en español con el largo suficiente para valer.',
    descriptionEn: NOTE_EN,
    workId: 'wrk_1',
    recordingId: 'rec_1',
    artistId: 'art_1',
    approvedAt: '2026-12-20T00:00:00.000Z',
    rulesVersion: '1.2',
    request: { reason: 'motivo', actor: 'mati', requestId: 'r', eventId: 'e', acceptedReviews: [] },
  } as ExtraEdition;
}

function sources(tracks: DailyTrack[], extras: ExtraEdition[] = []) {
  const byDate = new Map(tracks.map((t) => [t.date, t]));
  return {
    repository: { getByDate: vi.fn(async (date: string) => byDate.get(date) ?? null) },
    extras: {
      listExtras: vi.fn(async (range?: { from: string; to: string }) =>
        extras.filter((e) => !range || (e.editionDate >= range.from && e.editionDate <= range.to)),
      ),
    },
  };
}

const day = (date: string) =>
  preparedTrack(date, Number(date.slice(-2)), { descriptionEn: NOTE_EN });

describe('editionPermalink', () => {
  it('usa las rutas en inglés de la web', () => {
    expect(editionPermalink('2027-01-02')).toBe(
      'https://daywave.matiasgaleano.dev/en/tracks/2027-01-02',
    );
    expect(editionPermalink(`2027-01-02#${EXTRA_ID}`)).toBe(
      `https://daywave.matiasgaleano.dev/en/extras/2027-01-02/${EXTRA_ID}`,
    );
  });
});

describe('dueEditions', () => {
  it('no distribuye nada antes del estreno', async () => {
    const src = sources([day('2026-12-31')]);
    await expect(dueEditions(src, new Date('2026-12-31T20:00:00Z'))).resolves.toEqual([]);
    expect(src.repository.getByDate).not.toHaveBeenCalled();
  });

  it('arma la ordinaria del día con folio, nota en inglés y enlace', async () => {
    const src = sources([day('2027-01-02')]);
    const [due] = await dueEditions(src, new Date('2027-01-02T13:00:00Z'));
    expect(due).toEqual({
      ok: true,
      key: '2027-01-02',
      edition: {
        key: '2027-01-02',
        kind: 'daily',
        editionDate: '2027-01-02',
        folio: '002',
        title: 'Title 2',
        artist: 'Artist 2',
        album: 'Album',
        releaseYear: 1990,
        note: NOTE_EN,
        permalink: 'https://daywave.matiasgaleano.dev/en/tracks/2027-01-02',
      },
    });
  });

  it('la ordinaria se publica desde que su fecha empezó en todas las zonas hasta que terminó', async () => {
    const src = sources([day('2027-01-01'), day('2027-01-02')]);
    const early = await dueEditions(src, new Date('2027-01-02T11:59:59Z'));
    expect(early.map((d) => d.key)).toEqual(['2027-01-01']);
    const late = await dueEditions(src, new Date('2027-01-02T12:00:00Z'));
    expect(late.map((d) => d.key)).toEqual(['2027-01-02']);
  });

  it('no publica la primera edición antes de que empiece en todas las zonas', async () => {
    const src = sources([day('2027-01-01')]);
    await expect(dueEditions(src, new Date('2027-01-01T11:59:59Z'))).resolves.toEqual([]);
    expect(src.repository.getByDate).not.toHaveBeenCalled();
  });

  it('nunca lee una fecha futura', async () => {
    const src = sources([day('2027-01-02'), day('2027-01-03')]);
    await dueEditions(src, new Date('2027-01-03T11:59:59Z'));
    expect(src.repository.getByDate.mock.calls.map(([d]) => d)).not.toContain('2027-01-03');
  });

  it('bloquea una ordinaria incompleta o sin nota en inglés válida', async () => {
    const src = sources([
      { ...day('2027-01-01'), description: '' },
      { ...day('2027-01-02'), descriptionEn: 'short' },
    ]);
    await expect(dueEditions(src, new Date('2027-01-02T05:00:00Z'))).resolves.toEqual([
      { ok: false, key: '2027-01-01', reason: 'EDITION_TRACK_NOT_PUBLISHABLE' },
    ]);
    await expect(dueEditions(src, new Date('2027-01-02T13:00:00Z'))).resolves.toEqual([
      { ok: false, key: '2027-01-02', reason: 'EDITION_INVALID_ENGLISH_NOTE' },
    ]);
  });

  it('bloquea una fecha visible sin canción', async () => {
    const src = sources([]);
    await expect(dueEditions(src, new Date('2027-01-02T13:00:00Z'))).resolves.toEqual([
      { ok: false, key: '2027-01-02', reason: 'EDITION_TRACK_NOT_FOUND' },
    ]);
  });

  it('incluye una extraordinaria visible desde su publishAt y hasta su corte', async () => {
    const e = extra('2027-01-02', '2027-01-02T15:00:00.000Z');
    const src = sources([day('2027-01-02'), day('2027-01-03')], [e]);
    const before = await dueEditions(src, new Date('2027-01-02T14:59:59Z'));
    expect(before.map((d) => d.key)).toEqual(['2027-01-02']);
    const during = await dueEditions(src, new Date('2027-01-03T11:00:00Z'));
    expect(during.map((d) => d.key)).toEqual(['2027-01-02', `2027-01-02#${EXTRA_ID}`]);
    const extraDue = during[1];
    expect(extraDue).toMatchObject({
      ok: true,
      edition: {
        kind: 'extra',
        editionDate: '2027-01-02',
        permalink: `https://daywave.matiasgaleano.dev/en/extras/2027-01-02/${EXTRA_ID}`,
        note: NOTE_EN,
      },
    });
    expect(extraDue?.ok && extraDue.edition.folio).toBeUndefined();
    const after = await dueEditions(src, new Date('2027-01-03T12:00:00Z'));
    expect(after.map((d) => d.key)).toEqual(['2027-01-03']);
  });

  it('una extraordinaria publicada antes de su fecha UTC entra con su propio instante', async () => {
    const e = extra('2027-01-03', '2027-01-02T12:10:00.000Z');
    const src = sources([day('2027-01-02')], [e]);
    const due = await dueEditions(src, new Date('2027-01-02T12:30:00Z'));
    expect(due.map((d) => d.key)).toEqual(['2027-01-02', `2027-01-03#${EXTRA_ID}`]);
    expect(src.repository.getByDate.mock.calls.map(([d]) => d)).toEqual(['2027-01-02']);
  });
});

describe('ediciones sin datos de Spotify (cero persistencia)', () => {
  it('una edición sin datos de Spotify es publicable y solo enlaza a la web propia', async () => {
    const src = sources([day('2027-01-02')]);
    const [due] = await dueEditions(src, new Date('2027-01-02T13:00:00Z'));
    expect(due?.ok).toBe(true);
    expectNoSpotify(due);
  });

  it('una fila legada con campos de Spotify no los pasa a la edición', async () => {
    const legacy = {
      ...day('2027-01-02'),
      spotifyTrackId: fakeSpotifyId(4),
      spotifyUrl: fakeSpotifyUrl(4),
      coverUrl: 'https://i.scdn.co/image/synthetic',
    } as DailyTrack;
    const [due] = await dueEditions(sources([legacy]), new Date('2027-01-02T13:00:00Z'));
    expect(due?.ok).toBe(true);
    expectNoSpotify(due, fakeSpotifyId(4));
  });
});

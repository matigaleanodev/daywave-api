import { describe, expect, it } from 'vitest';
import { createResolver, type SongInput } from '../../src/catalog/resolve.ts';
import {
  ARTIST_A,
  clock,
  fakeSources,
  recording,
  release,
  SONG,
  type FakeSong,
} from '../support/catalog-fakes.ts';

const id = (n: number) => `cccccccc-0000-0000-0000-00000000000${n}`;
const resolveWith = (song: FakeSong, input: Partial<SongInput> = {}) =>
  createResolver(
    fakeSources([song]),
    clock,
  )({ title: song.title, artist: song.artistName, ...input });
const approved = (editorial: SongInput['editorial']) => ({ editorial });

describe('lanzamiento de la grabación elegida', () => {
  // La solista la grabó antes; lo aprobado es la interpretación posterior a dúo.
  const song: FakeSong = {
    ...SONG,
    recordings: [
      recording(id(1), 'Faro Azul', [release('Solo', '1972-01-01')]),
      recording(id(2), 'Faro Azul', [release('A Dúo', '1974-01-01')]),
    ],
  };

  it('usa el álbum y el año de la grabación aprobada, no los de la más antigua', async () => {
    const { draft } = await resolveWith(song, approved({ album: 'A Dúo', year: 1974 }));
    expect(draft.recording.mbid?.value).toBe(id(2));
    expect(draft.recording.observed).toMatchObject({ album: 'A Dúo', year: 1974 });
    expect(draft.cases).toContainEqual(
      expect.objectContaining({ field: 'earlier-recording', category: 'complementary' }),
    );
    expect(draft.dimensions).toMatchObject({ album: 'high', year: 'high' });
  });

  it('distingue la publicación original de la inclusión en el álbum aprobado', async () => {
    const { draft } = await resolveWith(
      {
        ...SONG,
        recordings: [
          recording(id(1), 'Faro Azul', [
            release('Faro Azul', '2022-12-19', { primaryType: 'Single' }),
            release('Mini', '2023-01-02', { primaryType: 'EP' }),
          ]),
        ],
      },
      approved({ album: 'Mini', year: 2022 }),
    );
    expect(draft.cases).toContainEqual(
      expect.objectContaining({ field: 'album', category: 'complementary' }),
    );
    expect(draft.recording.observed).toMatchObject({ singleDate: '2022-12-19' });
  });
});

describe('pistas editoriales', () => {
  const studio = recording(id(1), 'Faro Azul', [release('Primer Disco', '1991-05-01')]);
  const hints = { recordingMbid: id(2), album: 'Primer Disco', year: 1991 };

  it.each([
    [
      'un fragmento de un DJ-mix de terceros',
      recording(id(2), 'Faro Azul', [release('Mezcla', '2025', { ownArtist: false })], {
        disambiguation: 'part of “Mezcla” DJ-mix',
      }),
    ],
    [
      'una grabación en vivo',
      recording(id(2), 'Faro Azul', [release('En Vivo', '1992', { secondaryTypes: ['Live'] })], {
        disambiguation: 'live, 1992',
      }),
    ],
    [
      'una publicación no oficial',
      recording(id(2), 'Faro Azul', [release('Pirata', '1999', { official: false })]),
    ],
  ])('descarta %s y resuelve por título y artista', async (_name, bad) => {
    const { draft } = await resolveWith(
      { ...SONG, recordings: [studio, bad] },
      approved({ ...hints, artistMbid: ARTIST_A }),
    );
    expect(draft.recording.mbid?.value).toBe(id(1));
    expect(draft.rejectedRecordingMbid).toBe(id(2));
    expect(draft.cases).toContainEqual(
      expect.objectContaining({ field: 'hint', category: 'complementary' }),
    );
  });

  it('pide revisión si tras descartar la pista no llega al álbum aprobado', async () => {
    const bad = recording(id(2), 'Faro Azul', [release('Pirata', '1999', { official: false })]);
    const { draft } = await resolveWith(
      { ...SONG, recordings: [studio, bad] },
      approved({ recordingMbid: id(2), album: 'Otro Disco', year: 1991 }),
    );
    expect(draft.cases).toContainEqual(
      expect.objectContaining({ field: 'hint', category: 'discrepancy' }),
    );
  });

  it('acepta una grabación legítima aunque su duración sea muy distinta', async () => {
    const short = recording(id(2), 'Faro Azul', [release('Primer Disco', '1991-05-01')], {
      durationMs: 30_000,
    });
    const { draft } = await resolveWith({ ...SONG, recordings: [studio, short] }, approved(hints));
    expect(draft.recording.mbid).toMatchObject({ value: id(2), source: 'editorial' });
  });
});

describe('grabaciones que la búsqueda no trae', () => {
  it('recupera por identificador la que ListenBrainz conoce como escuchada', async () => {
    const { draft } = await resolveWith(
      {
        ...SONG,
        recordings: [
          recording(id(1), 'Faro Azul', [release('Vivo', '1994', { secondaryTypes: ['Live'] })], {
            disambiguation: 'live',
          }),
        ],
        unlisted: [recording(id(2), 'Faro Azul', [release('Primer Disco', '1991-05-01')])],
      },
      approved({ album: 'Primer Disco', year: 1991 }),
    );
    expect(draft.recording.mbid?.value).toBe(id(2));
    expect(draft.recording.album?.value).toBe('Primer Disco');
  });

  it('busca por la escritura original que registra la obra', async () => {
    const { draft } = await resolveWith(
      {
        ...SONG,
        workAliases: ['青い灯台'],
        recordings: [recording(id(1), '青い灯台', [release('青', '1984-04-25')])],
      },
      approved({ year: 1984 }),
    );
    expect(draft.recording.mbid?.value).toBe(id(1));
    expect(draft.recording.year?.value).toBe(1984);
  });
});

describe('información complementaria', () => {
  it('la falta de Wikidata queda registrada sin bajar la confianza de los datos', async () => {
    const song = { ...SONG, wikidataDate: undefined } as unknown as FakeSong;
    const { draft } = await resolveWith(song, approved({ album: 'Primer Disco', year: 1991 }));
    expect(draft.cases).toEqual([
      expect.objectContaining({ field: 'wikidata', category: 'complementary' }),
    ]);
    expect(draft.confidence).toBe('high');
  });
});

describe('coincidencias que no deben aceptarse solas', () => {
  it('no toma una versión extendida por la grabación original', async () => {
    const extended = recording(id(1), 'Faro Azul', [release('Primer Disco', '1991-05-01')], {
      disambiguation: 'extended 12″ single version',
    });
    const plain = recording(id(2), 'Faro Azul', [release('Primer Disco', '1991-05-01')]);
    const { draft } = await resolveWith({ ...SONG, recordings: [extended, plain] });
    expect(draft.recording.mbid?.value).toBe(id(2));
  });

  it('entre nombres idénticos decide quién tiene la canción, no el puntaje', async () => {
    const other = '33333333-3333-3333-3333-333333333333';
    const sources = fakeSources([
      { ...SONG, title: 'Otra Cosa', artistMbid: other, recordings: [] },
      SONG,
    ]);
    const search = sources.musicbrainz.searchArtists;
    sources.musicbrainz.searchArtists = async (name) => {
      const result = await search(name);
      return result.status === 'ok'
        ? { ...result, data: result.data.map((a, i) => ({ ...a, score: i === 0 ? 100 : 80 })) }
        : result;
    };
    const { draft } = await createResolver(
      sources,
      clock,
    )({
      title: SONG.title,
      artist: SONG.artistName,
    });
    expect(draft.artist.mbid?.value).toBe(ARTIST_A);
  });
});

describe('versiones de álbum', () => {
  it('una "LP / 12″ version" sigue siendo la grabación de estudio', async () => {
    const album = recording(id(2), 'Faro Azul', [release('Primer Disco', '1991-05-01')], {
      disambiguation: 'LP / 12″ version',
    });
    const { draft } = await resolveWith({ ...SONG, recordings: [album] });
    expect(draft.recording.type).toBe('studio');
  });
});

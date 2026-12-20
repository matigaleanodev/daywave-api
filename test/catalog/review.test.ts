import { describe, expect, it } from 'vitest';
import { importSongs } from '../../src/catalog/import.ts';
import { InMemoryCatalogRepository } from '../../src/catalog/in-memory-repository.ts';
import { createResolver, type SongInput } from '../../src/catalog/resolve.ts';
import { createCatalogService } from '../../src/catalog/service.ts';
import { preferredRecording } from '../../src/catalog/types.ts';
import {
  ARTIST_B,
  clock,
  fakeSources,
  recording,
  release,
  sequentialIds,
  SONG,
  type Fault,
  type FakeSong,
} from '../support/catalog-fakes.ts';

const id = (n: number) => `dddddddd-0000-0000-0000-00000000000${n}`;
const INPUT: SongInput = { title: 'Faro Azul', artist: 'Los Inventados' };
const original = recording(id(1), 'Faro Azul', [release('Primer Disco', '1991-05-01')]);
const later = recording(id(2), 'Faro Azul', [release('Otra Toma', '1995-01-01')]);
const ORIGINAL: FakeSong = { ...SONG, recordings: [original] };
const BOTH: FakeSong = { ...SONG, recordings: [original, later] };

function setup() {
  const repository = new InMemoryCatalogRepository();
  const service = createCatalogService(repository, { newId: sequentialIds(), now: clock });
  const add = async (songs: FakeSong[], input: SongInput = INPUT, fault: Fault = {}) => {
    const { draft, failures } = await createResolver(fakeSources(songs, fault), clock)(input);
    const saved = await service.save(draft, { failed: failures.map((f) => f.source) });
    return { ...saved, draft };
  };
  return { repository, service, add };
}

describe('segunda revisión: identidad', () => {
  it('la pista de un cover no le quita la grabación preferida al original', async () => {
    const cover: FakeSong = {
      ...ORIGINAL,
      artistName: 'Otra Banda',
      artistMbid: ARTIST_B,
      recordings: [recording(id(3), 'Faro Azul', [release('Versiones', '2005')])],
    };
    const { add } = setup();
    await add([ORIGINAL]);
    const { work } = await add([ORIGINAL, cover], {
      title: 'Faro Azul',
      artist: 'Otra Banda',
      editorial: { recordingMbid: id(1) },
    });
    expect(preferredRecording(work)?.mbid?.value).toBe(id(1));
  });

  it('un alias de la obra no arrastra otra canción del artista con ese nombre', async () => {
    const live = recording(id(1), 'Faro Azul', [release('Vivo', '1994', { official: false })]);
    const sources = fakeSources([
      { ...SONG, recordings: [live] },
      {
        ...SONG,
        title: 'Mar Rojo',
        workMbid: 'eeeeeeee-0000-0000-0000-000000000001',
        recordings: [recording(id(4), 'Mar Rojo', [release('Otro', '1980')])],
      },
    ]);
    sources.musicbrainz.work = async () => ({
      status: 'ok',
      data: { mbid: SONG.workMbid!, title: 'Faro Azul', aliases: ['Mar Rojo'], genres: [] },
      url: '',
      retrievedAt: '',
    });
    const { draft } = await createResolver(sources, clock)(INPUT);
    expect(draft.recording.mbid?.value).toBe(id(1));
  });

  it('una pista sin publicaciones propias no toma el álbum de otra grabación', async () => {
    const bare = recording(id(2), 'Faro Azul', []);
    const { draft } = await createResolver(
      fakeSources([{ ...SONG, recordings: [bare] }]),
      clock,
    )({ ...INPUT, editorial: { recordingMbid: id(2) } });
    expect(draft.recording.album).toBeUndefined();
    expect(draft.confidence).toBe('low');
  });

  it('solo una versión en vivo para un pedido de estudio pide decisión', async () => {
    const live = recording(
      id(1),
      'Faro Azul',
      [release('Vivo', '1994', { secondaryTypes: ['Live'] })],
      {
        disambiguation: 'live',
      },
    );
    const { draft } = await createResolver(
      fakeSources([{ ...SONG, recordings: [live] }]),
      clock,
    )(INPUT);
    expect(draft.cases).toContainEqual(
      expect.objectContaining({ field: 'recording', category: 'discrepancy' }),
    );
  });

  it('avisa si un crédito combinado terminó en la grabación de una sola parte', async () => {
    const { draft } = await createResolver(
      fakeSources([ORIGINAL]),
      clock,
    )({
      title: 'Faro Azul',
      artist: 'Los Inventados y Ana',
    });
    expect(draft.cases).toContainEqual(
      expect.objectContaining({ field: 'artist', category: 'discrepancy' }),
    );
  });
});

describe('segunda revisión: persistencia', () => {
  it('otra selección de la misma obra no borra la discrepancia de la preferida', async () => {
    const { add } = setup();
    await add([BOTH], { ...INPUT, editorial: { album: 'Primer Disco', year: 1980 } });
    const { work } = await add([BOTH], {
      ...INPUT,
      editorial: { album: 'Otra Toma', year: 1995 },
    });
    expect(work.cases).toContainEqual(
      expect.objectContaining({ field: 'year', category: 'discrepancy' }),
    );
    expect(preferredRecording(work)?.mbid?.value).toBe(id(1));
  });

  it('con Wikidata caída entra lo aprobado y aparece la contradicción', async () => {
    const { add } = setup();
    await add([ORIGINAL]);
    const { work } = await add(
      [ORIGINAL],
      { ...INPUT, editorial: { year: 1980 } },
      { wikidata: true },
    );
    expect(preferredRecording(work)?.year?.value).toBe(1980);
    expect(work.cases).toContainEqual(
      expect.objectContaining({ field: 'year', category: 'discrepancy' }),
    );
  });

  it('una consulta de artista fallida no pisa el nombre bueno', async () => {
    const { add, repository } = setup();
    const { work } = await add([ORIGINAL]);
    await add([ORIGINAL], INPUT, { artist: true });
    const artist = await repository.getArtist(work.artistIds[0]!);
    expect(artist?.name.reference).not.toBe('provisional');
  });

  it('una corrección sigue a la grabación aunque cambie la popularidad', async () => {
    const { add, service } = setup();
    const first = await add([ORIGINAL]);
    await service.correct(first.work.id, {
      field: 'year',
      value: '1990',
      source: 'prueba',
      reason: 'prueba',
    });
    const newer = recording(id(5), 'Faro Azul', [release('Primer Disco', '1989')]);
    const { work, recordingId } = await add([{ ...SONG, recordings: [newer, original] }]);
    expect(recordingId).toBe(work.preferredRecordingId);
    expect(preferredRecording(work)?.year?.value).toBe(1990);
  });
});

describe('última revisión: otra selección, casos y homónimos', () => {
  const approved = (album: string, year: number, recordingMbid?: string): SongInput => ({
    ...INPUT,
    editorial: { album, year, ...(recordingMbid && { recordingMbid }) },
  });
  const live = recording(id(5), 'Faro Azul', [
    release('En Vivo', '1999', { secondaryTypes: ['Live'] }),
  ]);
  const cover = (n: number, mbid: string, name: string): FakeSong => ({
    ...SONG,
    artistName: name,
    artistMbid: mbid,
    recordings: [recording(id(n), 'Faro Azul - Remasterizado', [release('Versiones', '2005')])],
  });

  it('una fuente caída no pone los datos de otra selección sobre la grabación preferida', async () => {
    const { add } = setup();
    await add([ORIGINAL]);
    const { work, recordingId } = await add([BOTH], approved('Otra Toma', 1995, id(2)), {
      wikidata: true,
    });
    expect(preferredRecording(work)?.year?.value).toBe(1991);
    expect(work.recordings.find((r) => r.id === recordingId)?.mbid?.value).toBe(id(2));
  });

  it('tras corregir a mano, otra selección aprobada es otra grabación', async () => {
    const songs = [{ ...ORIGINAL, recordings: [original, live] }];
    const { add, service } = setup();
    const first = await add(songs);
    await service.correct(first.work.id, {
      field: 'year',
      value: '1990',
      source: 'contratapa',
      reason: 'fecha real',
    });
    const { work, recordingId } = await add(songs, approved('En Vivo', 1999, id(5)));
    expect(recordingId).not.toBe(first.recordingId);
    expect(preferredRecording(work)).toMatchObject({
      year: { value: 1990 },
      album: { value: 'Primer Disco' },
    });
  });

  it('una consulta sin datos aprobados no borra la discrepancia con ellos', async () => {
    const { add } = setup();
    await add([ORIGINAL], approved('Primer Disco', 1980));
    const { work } = await add([ORIGINAL]);
    expect(work.cases.some((c) => c.field === 'year' && c.category === 'discrepancy')).toBe(true);
    expect(work.confidence).toBe('low');
  });

  it('enriquecer el original corregido conserva los casos del cover y lo verificado', async () => {
    const songs = [ORIGINAL, cover(3, ARTIST_B, 'Otra Banda')];
    const { add, service } = setup();
    const first = await add(songs);
    await add(songs, { title: 'Faro Azul', artist: 'Otra Banda', editorial: { year: 1980 } });
    await service.correct(first.work.id, {
      field: 'year',
      value: '1990',
      source: 'contratapa',
      reason: 'fecha real',
    });
    const { work } = await add(songs);
    expect(work.cases.some((c) => c.field === 'year' && c.recordingId)).toBe(true);
  });

  it('un cover no cambia el título y repetir dos covers no escribe', async () => {
    const third = '33333333-3333-3333-3333-333333333333';
    const songs = [ORIGINAL, cover(3, ARTIST_B, 'Otra Banda'), cover(4, third, 'Tercera Banda')];
    const a: SongInput = { title: 'Faro Azul', artist: 'Otra Banda', editorial: { year: 1980 } };
    const b: SongInput = { title: 'Faro Azul', artist: 'Tercera Banda', editorial: { year: 1981 } };
    const { add } = setup();
    await add(songs);
    await add(songs, a);
    await add(songs, b);
    const again = await add(songs, a);
    expect(again.work.title.value).toBe('Faro Azul');
    expect(again.outcome).toBe('unchanged');
  });

  it('fusionar conserva lo aprobado y la discrepancia de una grabación compartida', async () => {
    const { repository, service, add } = setup();
    const { work: source } = await add([ORIGINAL], approved('Primer Disco', 1980));
    const target = {
      ...source,
      id: 'wrk-destino',
      cases: [],
      recordings: source.recordings.map((r) => ({
        ...r,
        id: 'rec-destino',
        year: { ...r.year!, value: 1991, source: 'musicbrainz' as const },
      })),
      preferredRecordingId: 'rec-destino',
      version: 1,
    };
    await repository.commit({ works: [target], xrefs: [] });
    const merged = await service.merge(source.id, target.id, 'son la misma');
    expect(preferredRecording(merged)?.year?.value).toBe(1980);
    expect(merged.cases.some((c) => c.field === 'year')).toBe(true);
  });

  it('un título con (Reprise) no resuelve a la toma principal', async () => {
    const reprise = recording(id(6), 'Faro Azul (Reprise)', [
      release('Primer Disco', '1991-05-01'),
    ]);
    const songs = [{ ...SONG, recordings: [original, reprise] }];
    const { draft } = await createResolver(
      fakeSources(songs),
      clock,
    )({
      ...INPUT,
      title: 'Faro Azul (Reprise)',
    });
    expect(draft.recording.mbid?.value).toBe(id(6));
  });

  it('si falla la búsqueda de un homónimo no se elige al otro', async () => {
    const other: FakeSong = { ...SONG, artistMbid: ARTIST_B, recordings: [later] };
    const sources = fakeSources([ORIGINAL, other]);
    const search = sources.musicbrainz.recordings;
    sources.musicbrainz.recordings = async (title, mbid) =>
      mbid === SONG.artistMbid
        ? { status: 'error', url: '', error: 'GET failed: server-error (HTTP 503)' }
        : search(title, mbid);
    const { draft, failures } = await createResolver(sources, clock)(INPUT);
    expect(draft.artist.mbid).toBeUndefined();
    expect(failures.length).toBeGreaterThan(0);
  });
});

describe('última revisión: enlaces', () => {
  it('un fallo del proveedor no borra el candidato que estaba a revisar', async () => {
    const { repository, service } = setup();
    let verdict: 'review' | 'error' = 'review';
    const file = {};
    const run = () =>
      importSongs([{ key: '1', input: INPUT }], {
        resolve: createResolver(fakeSources([ORIGINAL]), clock),
        service,
        repository,
        links: {
          file,
          provider: {
            isrcSupport: () => ({ seen: 0, withIsrc: 0 }),
            resolve: async () => ({
              verdict,
              reasons: ['provider-error'],
              checkedAt: '2027-01-01T00:00:00.000Z',
              ...(verdict === 'review' && { trackId: 'sim', url: 'https://example.test/sim' }),
            }),
          },
        },
      });
    await run();
    verdict = 'error';
    await run();
    expect(Object.values(file)).toMatchObject([{ verdict: 'review' }]);
    // Cero persistencia: el archivo guarda solo el veredicto propio, nunca ID ni URL.
    expect(JSON.stringify(file)).not.toMatch(/"trackId"|"url"|example\.test/);
  });
});

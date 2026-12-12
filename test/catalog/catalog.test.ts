import { describe, expect, it } from 'vitest';
import { InMemoryCatalogRepository } from '../../src/catalog/in-memory-repository.ts';
import { createResolver, type SongInput } from '../../src/catalog/resolve.ts';
import { createCatalogService } from '../../src/catalog/service.ts';
import { preferredRecording } from '../../src/catalog/types.ts';
import {
  ARTIST_B,
  clock,
  fakeSources,
  REC_1,
  REC_2,
  recording,
  release,
  sequentialIds,
  SONG,
  type Fault,
  type FakeSong,
} from '../support/catalog-fakes.ts';

const INPUT: SongInput = { title: 'Faro Azul', artist: 'Los Inventados' };
const COVER: FakeSong = {
  title: 'Faro Azul',
  artistName: 'Otra Banda',
  artistMbid: ARTIST_B,
  genres: ['pop'],
  recordings: [recording(REC_2, 'Faro Azul', [release('Versiones', '2005-01-01')])],
};

function setup(songs: FakeSong[] = [SONG], fault: Fault = {}) {
  const repository = new InMemoryCatalogRepository();
  const service = createCatalogService(repository, { newId: sequentialIds(), now: clock });
  const add = async (input: SongInput = INPUT, faults: Fault = fault) => {
    const { draft, failures } = await createResolver(fakeSources(songs, faults), clock)(input);
    const saved = await service.save(draft, { failed: failures.map((f) => f.source) });
    return { ...saved, draft, failures };
  };
  return { repository, service, add };
}

describe('resolución y catálogo', () => {
  it('resolución inequívoca con procedencia', async () => {
    const { add } = setup();
    const { work, outcome } = await add();
    expect(outcome).toBe('created');
    expect(work).toMatchObject({ identity: 'linked', confidence: 'high', cases: [] });
    expect(preferredRecording(work)).toMatchObject({
      album: { value: 'Primer Disco', source: 'rule' },
      year: { value: 1991, source: 'rule' },
      mbid: { value: REC_1, source: 'musicbrainz', retrievedAt: expect.any(String) },
    });
    expect(work.recognition.listens?.value).toBe(10);
  });

  it('es idempotente: misma identidad, sin duplicados ni versiones nuevas', async () => {
    const { repository, add } = setup();
    const first = await add();
    const second = await add();
    expect(second.outcome).toBe('unchanged');
    expect(second.work.id).toBe(first.work.id);
    expect(repository.snapshot().works).toHaveLength(1);
    expect(repository.snapshot().artists).toHaveLength(1);
  });

  it('I-8: sin obra en MusicBrainz la identidad es provisional y la confianza media o menor', async () => {
    const noWork: FakeSong = { ...SONG };
    delete noWork.workMbid;
    delete noWork.wikidataDate;
    const { add } = setup([noWork]);
    const { work } = await add();
    expect(work.identity).toBe('provisional');
    expect(work.confidence).toBe('medium');
    expect(work.cases).toContainEqual(expect.objectContaining({ field: 'work', kind: 'missing' }));
  });

  it('I-9: un año distinto en Wikidata queda pendiente', async () => {
    const { add } = setup([{ ...SONG, wikidataDate: '1993-01-01' }]);
    const { work } = await add();
    expect(work.confidence).toBe('low');
    expect(work.cases).toContainEqual(
      expect.objectContaining({ field: 'year', kind: 'contradiction' }),
    );
  });

  it('los datos aprobados no se reemplazan; la discrepancia se informa', async () => {
    const { add } = setup();
    const { work } = await add({ ...INPUT, editorial: { album: 'Otro Disco', year: 1990 } });
    expect(preferredRecording(work)).toMatchObject({
      album: { value: 'Otro Disco', source: 'editorial' },
      year: { value: 1990 },
      observed: { album: 'Primer Disco', year: 1991 },
    });
    expect(work.cases.map((c) => c.field)).toEqual(expect.arrayContaining(['album', 'year']));
  });

  it('avisa si la grabación aprobada no coincide, sin usarla', async () => {
    const { add } = setup([SONG, COVER]);
    const { work } = await add({ ...INPUT, editorial: { recordingMbid: REC_2 } });
    expect(preferredRecording(work)?.mbid?.value).toBe(REC_1);
    expect(work.cases).toContainEqual(
      expect.objectContaining({ field: 'hint', kind: 'contradiction' }),
    );
  });

  it('homónimos con la misma canción: se presentan las alternativas', async () => {
    const namesake = { ...COVER, artistName: SONG.artistName };
    const { add } = setup([SONG, namesake]);
    const { work } = await add();
    expect(work.cases).toContainEqual(
      expect.objectContaining({ field: 'artist', kind: 'ambiguous' }),
    );
  });

  it('I-11: un cover sin obra con el mismo título va a revisión', async () => {
    const { add } = setup([SONG, COVER]);
    const original = await add();
    const cover = await add({ title: 'Faro Azul', artist: 'Otra Banda' });
    expect(cover.work.id).not.toBe(original.work.id);
    expect(cover.work.cases).toContainEqual(expect.objectContaining({ field: 'identity' }));
  });

  it('I-1: una remasterización de la misma obra reutiliza la identidad', async () => {
    const { add } = setup();
    const first = await add();
    const again = await add({ title: 'Faro Azul (Remastered 2011)', artist: 'Los Inventados' });
    expect(again.work.id).toBe(first.work.id);
    expect(again.work.recordings).toHaveLength(1);
  });

  it('una fuente caída no impide resolver ni inventa datos', async () => {
    const { add } = setup([SONG], { wikidata: true, listenbrainz: true });
    const { work, failures } = await add();
    expect(preferredRecording(work)?.album?.value).toBe('Primer Disco');
    expect(work.recognition).toEqual({});
    expect(failures.map((f) => f.source)).toContain('wikidata');
    expect(work.cases.some((c) => c.field === 'wikidata')).toBe(false);
  });

  it('un fallo posterior no degrada lo ya guardado', async () => {
    const { add } = setup();
    const first = await add();
    const later = await add(INPUT, { artist: true, listenbrainz: true, wikidata: true });
    expect(later.outcome).toBe('unchanged');
    expect(later.work).toEqual(first.work);
  });

  it('una corrección manda y no se pisa al volver a enriquecer ni a importar', async () => {
    const { add, service } = setup();
    const input = { ...INPUT, editorial: { album: 'Primer Disco', year: 1990 } };
    const { work } = await add(input);
    await service.correct(work.id, {
      field: 'year',
      value: '1989',
      source: 'contratapa',
      reason: 'error de la base',
    });
    const after = await add(input);
    expect(preferredRecording(after.work)?.year).toMatchObject({
      value: 1989,
      source: 'editorial',
    });
    expect(after.work.cases.some((c) => c.field === 'year')).toBe(false);
  });

  it('rechaza correcciones sin fuente o motivo', async () => {
    const { add, service } = setup();
    const { work } = await add();
    await expect(
      service.correct(work.id, { field: 'year', value: '1990', source: '', reason: '' }),
    ).rejects.toThrow('fuente y motivo');
  });

  it('fusiona identidades sin perder referencias', async () => {
    const { add, service, repository } = setup([SONG, COVER]);
    const keep = await add();
    const drop = await add({ title: 'Faro Azul', artist: 'Otra Banda' });
    const merged = await service.merge(drop.work.id, keep.work.id, 'misma composición');
    expect(merged.recordings).toHaveLength(2);
    expect(await repository.getXref(`mbr#${REC_2}`)).toBe(keep.work.id);
    expect((await service.currentWork(drop.work.id))?.id).toBe(keep.work.id);
    const reimport = await add({ title: 'Faro Azul', artist: 'Otra Banda' });
    expect(reimport.work.id).toBe(keep.work.id);
  });

  it('un cover con el mismo MBID de obra suma su grabación sin pisar la obra', async () => {
    const sameWork: FakeSong = { ...COVER, workMbid: SONG.workMbid! };
    const { add } = setup([SONG, sameWork]);
    const original = await add();
    const cover = await add({ title: 'Faro Azul', artist: 'Otra Banda' });
    expect(cover.work.id).toBe(original.work.id);
    expect(cover.work.credit.value).toBe('Los Inventados');
    expect(cover.work.preferredRecordingId).toBe(original.recordingId);
    expect(cover.recordingId).not.toBe(original.recordingId);
    const recorded = cover.work.recordings.find((r) => r.id === cover.recordingId)!;
    expect(recorded).toMatchObject({ credit: 'Otra Banda', mbid: { value: REC_2 } });
    expect(recorded.year?.value).toBe(2005);
    expect((await add()).recordingId).toBe(original.recordingId);
  });

  it('tras fusionar obras con MBID distintos, reimportar no las duplica', async () => {
    const other = { ...COVER, workMbid: 'bbbbbbbb-0000-0000-0000-000000000002' };
    const { add, service, repository } = setup([SONG, other]);
    const keep = await add();
    const drop = await add({ title: 'Faro Azul', artist: 'Otra Banda' });
    await service.merge(drop.work.id, keep.work.id, 'misma composición');
    expect((await add({ title: 'Faro Azul', artist: 'Otra Banda' })).work.id).toBe(keep.work.id);
    expect(repository.snapshot().works).toHaveLength(2);
  });

  it('un fallo en la primera corrida no deja valores provisorios ni duplica', async () => {
    const { add, repository } = setup();
    const first = await add(INPUT, { artist: true });
    expect(first.work.cases.filter((c) => c.kind === 'missing')).toEqual([]);
    const second = await add();
    expect(second.work.id).toBe(first.work.id);
    expect(second.work.credit).toMatchObject({ source: 'musicbrainz' });
    expect(repository.snapshot().works).toHaveLength(1);
    expect(repository.snapshot().artists).toHaveLength(1);
  });

  it('el catálogo no guarda nada de Spotify', async () => {
    const { add, repository } = setup();
    await add();
    expect(JSON.stringify(repository.snapshot()).toLowerCase()).not.toContain('spotify');
  });
});

describe('pista descartada en un catálogo existente', () => {
  it('la grabación corregida pasa a ser la preferida', async () => {
    const junk = recording(REC_2, 'Faro Azul', [release('Pirata', '1999', { official: false })]);
    const repository = new InMemoryCatalogRepository();
    const service = createCatalogService(repository, { newId: sequentialIds(), now: clock });
    const save = async (songs: FakeSong[], input: SongInput) =>
      service.save((await createResolver(fakeSources(songs), clock)(input)).draft);
    await save([{ ...SONG, recordings: [junk] }], {
      ...INPUT,
      editorial: { recordingMbid: REC_2 },
    });
    const { work } = await save([{ ...SONG, recordings: [...SONG.recordings, junk] }], {
      ...INPUT,
      editorial: { recordingMbid: REC_2 },
    });
    expect(preferredRecording(work)?.mbid?.value).toBe(REC_1);
  });
});

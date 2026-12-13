import { describe, expect, it } from 'vitest';
import { evaluate, type Assigned, type Candidate } from '../../src/editorial/rules.ts';
import { RULES_VERSION } from '../../src/editorial/types.ts';
import { addDays } from '../../src/shared/dates.ts';

const DATE = '2027-03-15';
const candidate = (extra: Partial<Candidate> = {}): Candidate => ({
  workId: 'wrk_new',
  artistId: 'art_a',
  artistName: 'Artista A',
  relatedArtistIds: [],
  relatedMbids: [],
  titleKey: 'tema nuevo',
  provisional: false,
  album: 'Disco',
  albumKey: 'disco',
  year: 1990,
  genre: 'accepted',
  confidence: 'high',
  recognized: true,
  openCases: [],
  ...extra,
});
const other = (date: string, extra: Partial<Assigned> = {}): Assigned => ({
  date,
  entryId: `ent_${date}`,
  workId: 'wrk_other',
  artistId: 'art_b',
  artistName: 'Artista B',
  relatedArtistIds: [],
  relatedMbids: [],
  titleKey: 'otro tema',
  provisional: false,
  ...extra,
});
const codes = (list: { code: string }[]) => list.map((r) => r.code);

describe('motor de reglas', () => {
  it('admite una canción válida e informa las reglas evaluadas y la versión', () => {
    const result = evaluate({ candidate: candidate(), date: DATE });
    expect(result.blocking).toEqual([]);
    expect(result.review).toEqual([]);
    expect(result.rulesVersion).toBe(RULES_VERSION);
    expect(result.evaluated.map((r) => r.rule)).toEqual(
      expect.arrayContaining(['D-1', 'D-2', 'D-3', 'D-7', 'D-10']),
    );
  });

  it.each([-19, -1, 1, 19])('bloquea el mismo artista a %i días (D-2)', (offset) => {
    const others = [other(addDays(DATE, offset), { artistId: 'art_a' })];
    const result = evaluate({ candidate: candidate(), date: DATE, others });
    expect(codes(result.blocking)).toEqual(['artist-window']);
  });

  it.each([-20, 20])('admite el mismo artista a %i días', (offset) => {
    const others = [other(addDays(DATE, offset), { artistId: 'art_a' })];
    expect(evaluate({ candidate: candidate(), date: DATE, others }).blocking).toEqual([]);
  });

  it.each([
    { kind: 'E-1' as const, reason: 'aniversario', evidence: 'registro verificado' },
    { kind: 'E-2' as const, reason: 'noticia', evidence: 'fuente oficial' },
    { kind: 'E-3' as const, reason: 'decisión editorial' },
  ])('la excepción $kind relaja solo la ventana de artista', (exception) => {
    const others = [other(addDays(DATE, 5), { artistId: 'art_a' })];
    const result = evaluate({ candidate: candidate(), date: DATE, others, exception });
    expect(result.blocking).toEqual([]);
    expect(result.exceptionsUsed).toEqual([exception]);
    expect(result.evaluated.find((r) => r.code === 'artist-window')?.outcome).toBe('excepted');
  });

  it.each([
    { exception: { kind: 'E-3' as const, reason: ' ' } },
    { exception: { kind: 'E-1' as const, reason: 'aniversario' } },
    { exception: { kind: 'E-3' as const, reason: 'x' }, actor: 'system' as const },
    { exception: { kind: 'E-9' as never, reason: 'x' } },
  ])('rechaza una excepción inválida: %j', (input) => {
    const others = [other(addDays(DATE, 5), { artistId: 'art_a' })];
    const result = evaluate({ candidate: candidate(), date: DATE, others, ...input });
    expect(codes(result.blocking)).toEqual(['exception-invalid', 'artist-window']);
    expect(result.exceptionsUsed).toEqual([]);
  });

  it('ninguna excepción alcanza repetición, género, vetos ni datos', () => {
    const result = evaluate({
      candidate: candidate({ genre: 'rejected', year: undefined as never }),
      date: DATE,
      others: [other('2027-01-02', { workId: 'wrk_new' })],
      vetoed: { work: 'no', artist: 'tampoco' },
      exception: { kind: 'E-3', reason: 'quiero' },
      accepted: ['genre-excluded', 'work-repeat', 'veto-work', 'data'],
    });
    expect(codes(result.blocking).sort()).toEqual(
      ['data', 'genre-excluded', 'veto-artist', 'veto-work', 'work-repeat'].sort(),
    );
  });

  it('la repetición de obra es por año editorial (I-3)', () => {
    const others = [other('2027-12-31', { workId: 'wrk_new' })];
    expect(evaluate({ candidate: candidate(), date: '2028-01-25', others }).blocking).toEqual([]);
    expect(
      codes(evaluate({ candidate: candidate(), date: '2027-06-01', others }).blocking),
    ).toEqual(['work-repeat']);
  });

  it('pide revisión ante un título igual sin obra enlazada (I-11)', () => {
    const others = [other('2027-01-02', { titleKey: 'tema nuevo', provisional: true })];
    const result = evaluate({ candidate: candidate(), date: DATE, others });
    expect(codes(result.review)).toEqual(['title-collision:wrk_other']);
    expect(
      evaluate({
        candidate: candidate(),
        date: DATE,
        others,
        accepted: ['title-collision:wrk_other'],
      }).review,
    ).toEqual([]);
  });

  it('género dudoso, casos abiertos y confianza baja requieren revisión; lo ausente avisa', () => {
    const result = evaluate({
      candidate: candidate({
        genre: 'review',
        confidence: 'low',
        recognized: false,
        openCases: [{ field: 'year', message: 'discrepancia' }],
      }),
    });
    expect(result.blocking).toEqual([]);
    expect(codes(result.review)).toEqual(['genre', 'case:year', 'confidence']);
    expect(codes(result.warnings)).toEqual(['recognition']);
  });

  it('las preferencias solo avisan (F-1, F-2, F-3)', () => {
    const others = [
      other(addDays(DATE, 30), { artistId: 'art_a', albumKey: 'disco' }),
      other(addDays(DATE, 3), { artistId: 'art_solo', relatedMbids: ['mb-a'] }),
      ...Array.from({ length: 5 }, (_, i) => other(`2027-0${i + 5}-01`, { artistId: 'art_a' })),
    ];
    const result = evaluate({ candidate: candidate({ artistMbid: 'mb-a' }), date: DATE, others });
    expect(result.blocking).toEqual([]);
    expect(codes(result.warnings)).toEqual(['F-1', 'F-2', 'F-3']);
  });

  it('las notas atadas a otra fecha bloquean (D-7)', () => {
    const result = evaluate({ candidate: candidate({ dateBound: '2027-03-01' }), date: DATE });
    expect(codes(result.blocking)).toEqual(['date-bound-notes']);
  });

  it('las ediciones antiguas sin adoptar bloquean la asignación', () => {
    const result = evaluate({ candidate: candidate(), date: DATE, unadopted: ['2027-01-04'] });
    expect(codes(result.blocking)).toEqual(['unadopted']);
  });
});

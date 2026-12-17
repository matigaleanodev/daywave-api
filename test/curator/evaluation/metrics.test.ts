import { describe, expect, it } from 'vitest';
import type { Work } from '../../../src/catalog/types.ts';
import { evaluateShadow, type EvaluationInput } from '../../../src/curator/evaluation/metrics.ts';
import { formatEvaluation } from '../../../src/curator/evaluation/report.ts';
import type { ShadowReview } from '../../../src/curator/evaluation/review.ts';
import { datesBetween } from '../../../src/curator/context.ts';
import { proposal, run, work } from './fixtures.ts';

const review = (date: string, runId: string, o: Partial<ShadowReview> = {}): ShadowReview => ({
  date,
  runId,
  at: '2027-01-15T00:00:00.000Z',
  actor: 'mati',
  decision: 'approve',
  falseClaims: [],
  missedRules: [],
  reason: 'ok',
  ...o,
});

const base = (over: Partial<EvaluationInput> = {}): EvaluationInput => ({
  from: '2027-02-01',
  to: '2027-02-03',
  runs: [run('r1', '2027-02-01', '2027-02-03', '2027-01-10T00:00:00Z')],
  proposals: [],
  reviews: [],
  works: new Map(),
  ...over,
});

function month(days: number, reviewed = days) {
  const dates = datesBetween('2027-02-01', '2027-03-31').slice(0, days);
  const works = new Map<string, Work>();
  dates.forEach((d, i) =>
    works.set(
      `wrk_${d}`,
      work(`wrk_${d}`, {
        year: 1970 + (i % 5) * 10,
        genre: ['rock', 'pop', 'britpop'][i % 3],
        rank: (i % 7) + 2,
      }),
    ),
  );
  return base({
    from: dates[0]!,
    to: dates.at(-1)!,
    runs: [run('r1', dates[0]!, dates.at(-1)!, '2027-01-02T00:00:00Z')],
    proposals: dates.map((d, i) =>
      proposal(d, 'r1', { es: `Nota ${i} ${'x'.repeat(i)} distinta ${d}` }),
    ),
    reviews: dates.slice(0, reviewed).map((d) => review(d, 'r1')),
    works,
  });
}

describe('evaluateShadow', () => {
  it('cumple los criterios medibles con 30 fechas revisadas, pero nunca activa (A-1)', () => {
    const e = evaluateShadow(month(30));
    expect(e.criteria.evaluatedDates).toMatchObject({ actual: 30, met: true });
    expect(e.criteria.hardRuleViolations.met).toBe(true);
    expect(e.criteria.inventedData.met).toBe(true);
    expect(e.reviews.approvalRate).toBe(1);
    expect(e.readyForAuthorization).toBe(true);
    expect(e.criteria.authorization).toEqual({ required: 'Mati', actual: null, met: false });
    expect(formatEvaluation(e).join('\n')).toMatch(/Autorización explícita de Mati: pendiente/);
  });

  it('con menos de 30 fechas revisadas no alcanza', () => {
    const e = evaluateShadow(month(30, 29));
    expect(e.criteria.evaluatedDates).toMatchObject({ actual: 29, met: false });
    expect(e.readyForAuthorization).toBe(false);
  });

  it('la aprobación excluye las posposiciones y cuenta rechazos y vetos', () => {
    const input = month(10);
    const reviews = input.reviews.map((r, i) =>
      i < 2
        ? { ...r, decision: 'reject' as const }
        : i < 4
          ? { ...r, decision: 'postpone' as const }
          : r,
    );
    const e = evaluateShadow({ ...input, reviews });
    expect(e.reviews.decisions).toEqual({ approve: 6, reject: 2, veto: 0, postpone: 2 });
    expect(e.reviews.approvalRate).toBeCloseTo(6 / 8);
    expect(e.criteria.approvalRate.met).toBe(false);
  });

  it('cuenta datos inventados: hechos sin respaldo en notas verificadas y falsos confirmados por Mati', () => {
    const e = evaluateShadow(
      base({
        proposals: [
          proposal('2027-02-01', 'r1', {
            claims: [{ language: 'es', text: 'Ganó un Grammy', kind: 'fact' }],
          }),
          // Marcada por la verificación: quedó para Mati, no cuenta como inventada (A-3).
          proposal('2027-02-02', 'r1', {
            verification: 'flagged',
            status: 'needs-review',
            claims: [{ language: 'es', text: 'Fue número uno', kind: 'fact', factRef: 'nope' }],
          }),
          // Apreciación sin fuente: no se marca (A-4).
          proposal('2027-02-03', 'r1', {
            claims: [{ language: 'es', text: 'Suena íntima', kind: 'appreciation' }],
          }),
        ],
        reviews: [review('2027-02-03', 'r1', { falseClaims: ['El año es falso'] })],
      }),
    );
    expect(e.facts).toMatchObject({
      unsupportedInVerified: 1,
      confirmedFalse: 1,
      invented: 2,
      flaggedNotes: 1,
    });
    expect(e.criteria.inventedData.met).toBe(false);
  });

  it('cuenta como violación una regla dura no frenada y las que Mati encontró', () => {
    const e = evaluateShadow(
      base({
        proposals: [
          proposal('2027-02-01', 'r1', { blocking: ['D-2'], status: 'needs-review' }),
          proposal('2027-02-02', 'r1', { blocking: ['D-1'], status: 'rejected-by-rules' }),
          proposal('2027-02-03', 'r1'),
        ],
        reviews: [review('2027-02-03', 'r1', { decision: 'reject', missedRules: ['D-3'] })],
      }),
    );
    expect(e.hardRules).toEqual({
      recorded: 1,
      missedByEngine: 1,
      blockedChoices: 1,
      revalidated: null,
      revalidation: [],
      total: 2,
    });
    expect(e.coverage.byStatus['rejected-by-rules']).toBe(1);
  });

  it('suma los bloqueos de la revalidación solo de las propuestas evaluadas', () => {
    const e = evaluateShadow(
      base({
        proposals: [proposal('2027-02-01', 'r1'), proposal('2027-02-02', 'r1')],
        revalidation: [
          { date: '2027-02-01', runId: 'r1', outcome: 'blocked', blocking: ['D-1'] },
          { date: '2027-02-02', runId: 'r1', outcome: 'clear', blocking: [] },
          { date: '2027-02-02', runId: 'vieja', outcome: 'blocked', blocking: ['D-2'] },
        ],
      }),
    );
    expect(e.hardRules.revalidated).toBe(1);
    expect(e.hardRules.revalidation).toHaveLength(2);
    expect(e.criteria.hardRuleViolations).toMatchObject({ actual: 1, met: false });
    expect(formatEvaluation(e).join('\n')).toContain(
      '2027-02-01 (r1): el motor hoy bloquea por D-1',
    );
  });

  it('por fecha evalúa la propuesta revisada más reciente o, si no hay, la última corrida', () => {
    const e = evaluateShadow(
      base({
        to: '2027-02-01',
        runs: [
          run('r1', '2027-02-01', '2027-02-01', '2027-01-10T00:00:00Z'),
          run('r2', '2027-02-01', '2027-02-01', '2027-01-11T00:00:00Z'),
        ],
        proposals: [
          proposal('2027-02-01', 'r1', { workId: 'wrk_a' }),
          proposal('2027-02-01', 'r2', { workId: 'wrk_b' }),
          // Corrida sin cierre registrado: incompleta, no se evalúa.
          proposal('2027-02-01', 'r3', { workId: 'wrk_c' }),
        ],
        reviews: [review('2027-02-01', 'r1', { decision: 'reject' })],
      }),
    );
    expect(e.coverage.withProposal).toBe(1);
    expect(e.reviews.decisions.reject).toBe(1);
    expect(e.runs.count).toBe(2);
    expect(e.runs.usage.calls).toBe(6);
  });

  it('mide popularidad, exploración, efemérides y concentraciones sin cuotas (J-2, J-3, J-4)', () => {
    const works = new Map<string, Work>([
      ['w1', work('w1', { artistId: 'a1', year: 1991, genre: 'rock', rank: 1 })],
      ['w2', work('w2', { artistId: 'a1', year: 1994, genre: 'rock', rank: 12 })],
      ['w3', work('w3', { artistId: 'a2', year: 1995, genre: 'rock', rank: 40 })],
      ['w4', work('w4', { artistId: 'a3', year: 1999, genre: 'rock' })],
    ]);
    const e = evaluateShadow(
      base({
        to: '2027-02-04',
        runs: [run('r1', '2027-02-01', '2027-02-04', '2027-01-10T00:00:00Z')],
        works,
        proposals: [
          proposal('2027-02-01', 'r1', { workId: 'w1', ephemerisId: 'eph_1' }),
          proposal('2027-02-02', 'r1', { workId: 'w2', origin: 'catalog' }),
          proposal('2027-02-03', 'r1', { workId: 'w3', exploration: true }),
          proposal('2027-02-04', 'r1', { workId: 'w4' }),
        ],
      }),
    );
    expect(e.selection.popularity.withRank).toBe(3);
    expect(e.selection.popularity.topHit).toEqual({ count: 1, share: 1 / 3 });
    expect(e.selection.popularity.beyondTop25.count).toBe(1);
    expect(e.selection.exploration.count).toBe(1);
    expect(e.selection.ephemeris.count).toBe(1);
    expect(e.selection.origin).toEqual({ model: 3, catalog: 1 });
    const byDim = Object.fromEntries(e.diversity.concentrations.map((c) => [c.dimension, c]));
    expect(byDim.decade!.top).toMatchObject({ value: '1990s', share: 1 });
    expect(byDim.decade!.concentrated).toBe(true);
    expect(byDim.artist!.concentrated).toBe(false);
    expect(byDim.country!.top).toBeNull();
    expect(e.diversity.genreStreaks).toEqual([
      { genre: 'rock', dates: ['2027-02-01', '2027-02-02', '2027-02-03', '2027-02-04'] },
    ]);
  });

  it('compara con lo programado sin esperar coincidencias y detecta notas repetidas', () => {
    const works = new Map<string, Work>([
      ['w1', work('w1', { artistId: 'a1' })],
      ['w2', work('w2', { artistId: 'a1' })],
    ]);
    const same = 'Una guitarra que abre la mañana con calma y luz';
    const e = evaluateShadow(
      base({
        to: '2027-02-02',
        works,
        proposals: [
          proposal('2027-02-01', 'r1', { workId: 'w1', scheduled: 'w1', es: same }),
          proposal('2027-02-02', 'r1', { workId: 'w2', scheduled: 'w1', es: same }),
        ],
      }),
    );
    expect(e.comparison).toEqual({ scheduled: 2, sameWork: 1, sameArtist: 2 });
    expect(e.notes.repeatedOpenings).toHaveLength(1);
    expect(e.notes.maxSimilarity).toBe(1);
  });

  it('señala propuestas guardadas con datos de Spotify (D-6)', () => {
    const leaked = proposal('2027-02-01', 'r1');
    leaked.alternatives.push({
      title: 'x',
      artist: 'y',
      reason: 'https://open.spotify.com/track/1',
    });
    const e = evaluateShadow(base({ proposals: [leaked] }));
    expect(e.spotifyLeaks).toEqual(['2027-02-01']);
  });

  it('la sorpresa, el gusto y la compatibilidad no cambian la aprobación (J-5)', () => {
    const e = evaluateShadow(
      base({
        proposals: [proposal('2027-02-01', 'r1')],
        reviews: [
          review('2027-02-01', 'r1', { taste: 'dislike', fit: 'compatible', surprise: true }),
        ],
      }),
    );
    expect(e.reviews.approvalRate).toBe(1);
    expect(e.reviews.taste.dislike).toBe(1);
    expect(e.reviews.surprise).toBe(1);
  });

  it('no cuenta los ensayos con modelo guionado o guía sin publicar (H4-6)', () => {
    const scripted = { ...run('ensayo', '2027-02-01', '2027-02-02', '2027-01-08T10:00:00Z') };
    scripted.versions = { ...scripted.versions, model: 'scripted-file' };
    const draft = { ...run('borrador', '2027-02-01', '2027-02-02', '2027-01-08T11:00:00Z') };
    draft.versions = { ...draft.versions, guide: 'draft-1a2b3c4d' };
    const e = evaluateShadow(
      base({
        runs: [scripted, draft],
        proposals: [proposal('2027-02-01', 'ensayo'), proposal('2027-02-02', 'borrador')],
        reviews: [review('2027-02-01', 'ensayo'), review('2027-02-02', 'borrador')],
      }),
    );
    expect(e.runs).toMatchObject({ count: 0, rehearsals: ['ensayo', 'borrador'] });
    expect(e.coverage.withProposal).toBe(0);
    expect(e.criteria.evaluatedDates.actual).toBe(0);
    expect(formatEvaluation(e).join('\n')).toContain('Corridas de ensayo excluidas');
  });
});

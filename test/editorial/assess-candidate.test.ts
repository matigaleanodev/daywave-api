/**
 * `assessCandidate`: la evaluación de solo lectura que usa el curador en sombra para filtrar
 * candidatas antes de redactar notas. Reutiliza el motor de reglas sobre la programación
 * vigente más elecciones hipotéticas; nunca escribe.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Assigned } from '../../src/editorial/rules.ts';
import { seedEphemeris, verifiedEphemeris } from '../support/ephemeris-editorial.ts';
import { work, world } from '../support/editorial.ts';

const DATE = '2027-05-21';
const NEAR = '2027-05-11';
const FAR = '2027-08-01';

const rules = (results: { rule: string }[]) => results.map((r) => r.rule);

describe('assessCandidate', () => {
  it('una obra limpia en una fecha libre no tiene bloqueos y no escribe nada', async () => {
    const w = world([work(1)]);
    const transact = vi.spyOn(w.store, 'transact');
    const result = await w.service.assessCandidate(DATE, { workId: 'wrk_1' });
    expect(result).toMatchObject({ date: DATE, workId: 'wrk_1', recordingId: 'rec_1' });
    expect(result.evaluation.blocking).toEqual([]);
    expect(result.dateStatus).toEqual({
      visible: false,
      protected: false,
      pinned: false,
      reservedFor: [],
    });
    expect(result.ephemerisProblems).toEqual([]);
    expect(transact).not.toHaveBeenCalled();
  });

  it('D-2 contra la programación vigente', async () => {
    const w = world([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    await w.service.assign(NEAR, await w.approved(1));
    const result = await w.service.assessCandidate(DATE, { workId: 'wrk_2' });
    expect(rules(result.evaluation.blocking)).toContain('D-2');
    const far = await w.service.assessCandidate(FAR, { workId: 'wrk_2' });
    expect(rules(far.evaluation.blocking)).not.toContain('D-2');
  });

  it('D-1 y D-2 contra elecciones hipotéticas de la misma corrida', async () => {
    const w = world([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    const first = await w.service.assessCandidate(NEAR, { workId: 'wrk_1' });
    const picked: Assigned = { ...first.candidate, date: NEAR, entryId: 'shadow:1' };
    const sameArtist = await w.service.assessCandidate(
      DATE,
      { workId: 'wrk_2' },
      {
        hypothetical: [picked],
      },
    );
    expect(rules(sameArtist.evaluation.blocking)).toContain('D-2');
    const repeated = await w.service.assessCandidate(
      FAR,
      { workId: 'wrk_1' },
      {
        hypothetical: [picked],
      },
    );
    expect(rules(repeated.evaluation.blocking)).toContain('D-1');
    // Una hipótesis en la misma fecha se reemplaza, no compite consigo misma.
    const same = await w.service.assessCandidate(
      NEAR,
      { workId: 'wrk_2' },
      {
        hypothetical: [picked],
      },
    );
    expect(same.evaluation.blocking).toEqual([]);
  });

  it('la fecha ocupada se evalúa como reemplazo e informa al ocupante', async () => {
    const w = world([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    const entry = await w.approved(1);
    await w.service.assign(DATE, entry);
    const result = await w.service.assessCandidate(DATE, { workId: 'wrk_2' });
    expect(result.dateStatus.occupiedBy).toBe(entry);
    expect(result.evaluation.blocking).toEqual([]);
  });

  it('la fecha fijada queda informada para que el curador no la toque', async () => {
    const w = world([work(1), work(2)]);
    await w.service.assign(DATE, await w.approved(1));
    await w.service.setPinned(DATE, true);
    const result = await w.service.assessCandidate(DATE, { workId: 'wrk_2' });
    expect(result.dateStatus.pinned).toBe(true);
  });

  it('un veto bloquea', async () => {
    const w = world([work(1)]);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    const result = await w.service.assessCandidate(DATE, { workId: 'wrk_1' });
    expect(result.evaluation.blocking.length).toBeGreaterThan(0);
  });

  it('E-1 con efeméride P1 verificada relaja D-2 y arma la evidencia desde el registro', async () => {
    const w = world([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    await w.service.assign(NEAR, await w.approved(1));
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    const result = await w.service.assessCandidate(
      DATE,
      { workId: 'wrk_2' },
      {
        exception: {
          kind: 'E-1',
          reason: 'aniversario',
          evidence: 'texto libre',
          ephemerisId: eph.id,
        },
      },
    );
    expect(result.ephemerisProblems).toEqual([]);
    expect(result.evaluation.blocking).toEqual([]);
    expect(result.evaluation.evaluated).toEqual(
      expect.arrayContaining([expect.objectContaining({ rule: 'D-2', outcome: 'excepted' })]),
    );
    expect(result.evaluation.exceptionsUsed[0]?.evidence).toContain(eph.id);
  });

  it('E-1 sin efeméride válida no se aplica y D-2 sigue bloqueando', async () => {
    const w = world([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    await w.service.assign(NEAR, await w.approved(1));
    const result = await w.service.assessCandidate(
      DATE,
      { workId: 'wrk_2' },
      {
        exception: {
          kind: 'E-1',
          reason: 'aniversario',
          evidence: 'texto',
          ephemerisId: 'eph_AAAAAAAAAAAAAAAA',
        },
      },
    );
    expect(result.ephemerisProblems).toHaveLength(1);
    expect(rules(result.evaluation.blocking)).toContain('D-2');
  });

  it('E-3 es solo de Mati: el curador no puede usarla', async () => {
    const w = world([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    await w.service.assign(NEAR, await w.approved(1));
    const result = await w.service.assessCandidate(
      DATE,
      { workId: 'wrk_2' },
      {
        exception: { kind: 'E-3', reason: 'me gusta', evidence: 'decisión' },
      },
    );
    expect(result.evaluation.blocking.length).toBeGreaterThan(0);
    expect(result.evaluation.exceptionsUsed).toEqual([]);
  });

  it('obra inexistente o fecha inválida fallan sin escribir', async () => {
    const w = world([work(1)]);
    await expect(w.service.assessCandidate(DATE, { workId: 'wrk_9' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      w.service.assessCandidate('2027-02-30', { workId: 'wrk_1' }),
    ).rejects.toMatchObject({ code: 'INVALID' });
  });
});

/**
 * Validación con notas reutilizando los casos de uso completos (propose → aprobación ensayada →
 * assign con reemplazo) sobre el ensayo: nada llega a la tabla real y nada queda aprobado (A-7).
 */
import { describe, expect, it, vi } from 'vitest';
import { validateProposals } from '../../../src/curator/selection/validate.ts';
import { NOTES, work } from '../../support/editorial.ts';
import { selectionWorld } from './support.ts';

const D1 = '2027-02-01';
const D2 = '2027-02-06';

describe('validación con los casos de uso existentes', () => {
  it('una propuesta limpia podría cargarse; la tabla real no se toca', async () => {
    const w = selectionWorld([work(1), work(2)]);
    const transact = vi.spyOn(w.store, 'transact');
    const { rehearsal } = w.rehearse();
    const [result] = await validateProposals(rehearsal, [
      { date: D1, workId: 'wrk_1', notes: NOTES },
    ]);
    expect(result).toMatchObject({ status: 'loadable', review: [] });
    expect(transact).not.toHaveBeenCalled();
    expect(await w.store.list('ENTRY')).toEqual([]);
    expect(await w.store.get('DAY', D1)).toBeNull();
  });

  it('A-2: sin nota en inglés no puede aprobarse', async () => {
    const w = selectionWorld([work(1)]);
    const { rehearsal } = w.rehearse();
    const [result] = await validateProposals(rehearsal, [
      { date: D1, workId: 'wrk_1', notes: { es: NOTES.es } },
    ]);
    // La aprobación de la selección no alcanza: sin las dos notas la fecha no se asigna.
    expect(result).toMatchObject({ step: 'assign', message: expect.stringMatching(/notas/) });
    expect(result?.status).not.toBe('loadable');
  });

  it('las reglas duras frenan en el orden de fecha, contando las propuestas anteriores', async () => {
    const w = selectionWorld([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    const { rehearsal } = w.rehearse();
    const results = await validateProposals(rehearsal, [
      { date: D2, workId: 'wrk_2', notes: NOTES },
      { date: D1, workId: 'wrk_1', notes: NOTES },
    ]);
    expect(results.map((r) => [r.date, r.status, r.step, r.code])).toEqual([
      [D1, 'loadable', undefined, undefined],
      [D2, 'blocked', 'assign', 'RULE_VIOLATION'],
    ]);
  });

  it('una fecha fijada no se reemplaza y un veto frena', async () => {
    const w = selectionWorld([work(1), work(2), work(3)]);
    await w.service.assign(D1, await w.approved(1));
    await w.service.setPinned(D1, true);
    await w.service.setVeto('work', 'wrk_3', true, { reason: 'prueba' });
    const { rehearsal } = w.rehearse();
    const results = await validateProposals(rehearsal, [
      { date: D1, workId: 'wrk_2', notes: NOTES },
      { date: D2, workId: 'wrk_3', notes: NOTES },
    ]);
    expect(results.map((r) => r.status)).toEqual(['blocked', 'blocked']);
    expect((await w.store.get('DAY', D1))?.data).toMatchObject({ pinned: true });
  });
});

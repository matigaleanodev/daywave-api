import { describe, expect, it, vi } from 'vitest';
import { revalidate } from '../../../src/curator/evaluation/revalidate.ts';
import type { ShadowProposal } from '../../../src/curator/types.ts';
import { work, world } from '../../support/editorial.ts';
import { proposal } from './fixtures.ts';

/** Propuesta de la obra `n` del mundo sintético (`wrk_n`, `rec_n`). */
const pick = (date: string, n: number, status?: ShadowProposal['status']): ShadowProposal => {
  const p = proposal(date, 'r1', { workId: `wrk_${n}`, ...(status && { status }) });
  return { ...p, candidate: { ...p.candidate!, recordingId: `rec_${n}` } };
};

describe('revalidate', () => {
  it('vuelve a pasar las propuestas por el motor sin escribir nada', async () => {
    const w = world([work(1), work(2)]);
    const transact = vi.spyOn(w.store, 'transact');
    const result = await revalidate(
      [pick('2027-03-01', 1), pick('2027-05-01', 2)],
      w.service.assessCandidate,
    );
    expect(result.map((r) => r.outcome)).toEqual(['clear', 'clear']);
    expect(transact).not.toHaveBeenCalled();
  });

  it('encuentra lo que la corrida no registró: D-2 entre propuestas y D-1 contra lo programado', async () => {
    const w = world([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' }), work(3)]);
    await w.service.assign('2027-03-20', await w.approved(3));
    const result = await revalidate(
      [pick('2027-03-01', 1), pick('2027-03-05', 2), pick('2027-03-10', 3)],
      w.service.assessCandidate,
    );
    expect(result.find((r) => r.date === '2027-03-05')).toMatchObject({
      outcome: 'blocked',
      blocking: expect.arrayContaining(['D-2']) as string[],
    });
    expect(result.find((r) => r.date === '2027-03-10')).toMatchObject({
      outcome: 'blocked',
      blocking: expect.arrayContaining(['D-1']) as string[],
    });
  });

  it('solo revalida propuestas que llegarían a Mati y marca las obras que no están en el catálogo', async () => {
    const w = world([work(1)]);
    const missing = proposal('2027-03-02', 'r1', { workId: 'wrk_9' });
    const result = await revalidate(
      [pick('2027-03-01', 1, 'rejected-by-rules'), missing, pick('2027-03-03', 1, 'failed')],
      w.service.assessCandidate,
    );
    expect(result).toEqual([
      { date: '2027-03-02', runId: 'r1', outcome: 'unresolved', blocking: [] },
    ]);
  });
});

import { describe, expect, it } from 'vitest';
import {
  promotable,
  runAutopilot,
  STATE_KEY,
  type AutopilotDeps,
} from '../../src/curator/autopilot.ts';
import { RESOLVED_IN_REHEARSAL } from '../../src/curator/selection/select.ts';
import type { ShadowProposal } from '../../src/curator/types.ts';
import { ScriptedCuratorModel } from '../../src/curator/model.ts';
import { createEphemerisRepository } from '../../src/ephemeris/repository.ts';
import type { TickContext } from '../../src/editorial/tick.ts';
import { createTimeBudget } from '../../src/shared/time-budget.ts';
import {
  candidateFor,
  curatorWorld,
  fakeNotes,
  fakeSelector,
  goodNotes,
  passing,
} from '../support/curator.ts';
import { NOTES } from '../support/editorial.ts';

const NOW = new Date('2026-12-21T12:00:00Z');

function setup() {
  const w = curatorWorld();
  const selector = fakeSelector({
    '2027-01-01': { n: 1 },
    '2027-01-02': { n: 2 },
    '2027-02-07': { n: 3 },
    '2027-02-08': { n: 4 },
  });
  const deps: AutopilotDeps = {
    store: w.store,
    catalog: w.catalog,
    ephemerides: createEphemerisRepository(w.store),
    service: w.service,
    model: () => Promise.resolve(new ScriptedCuratorModel({ select: [{}] })),
    resolve: () => Promise.reject(new Error('sin red')),
    playback: { resolve: () => Promise.resolve({ kind: 'available', trackId: 'x' }) },
    stages: {
      selector,
      notes: fakeNotes(() => {
        const base = goodNotes();
        return { ...base, notes: { ...base.notes, ...NOTES } };
      }),
    },
  };
  const ctx = (now = NOW) =>
    ({
      now,
      tickId: 'tick',
      budget: createTimeBudget({ deadlineMs: Date.now() + 600_000, reserveMs: 0 }),
      log: (e: string, f?: unknown) => {
        if (process.env.DBG) console.log(e, f);
      },
    }) as unknown as TickContext;
  return { w, deps, ctx, selector };
}

describe('curador autónomo', () => {
  it('completa un hueco y un respaldo por tick sin aprobación de Mati, sin repetir lo hecho', async () => {
    const { w, deps, ctx } = setup();
    const first = await runAutopilot(deps, ctx());
    expect(first.counts).toMatchObject({ filled: 1, backups: 1, failed: 0 });
    expect((await w.store.list('DAY')).map((d) => d.date)).toEqual(['2027-01-01']);
    expect((await w.projected()).map((t) => t.date)).toEqual(['2027-01-01']);
    const entries = (await w.store.list('ENTRY')).map(
      (i) => i.data as { state: string; date?: string },
    );
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.state === 'approved')).toBe(true);
    expect(entries.filter((e) => !e.date)).toHaveLength(1);
    const events = await w.store.list('EVENT#2026');
    expect(events.every((e) => (e.data as { actor: string }).actor === 'system')).toBe(true);

    // Siguiente tick: la fecha siguiente; el respaldo espera su reintento.
    const second = await runAutopilot(deps, ctx());
    expect(second.counts).toMatchObject({ filled: 1, backups: 0 });
    expect((await w.store.list('DAY')).map((d) => d.date)).toEqual(['2027-01-01', '2027-01-02']);
    expect(await w.store.get(STATE_KEY.pk, STATE_KEY.date)).not.toBeNull();
  });

  it('no toca fechas con edición', async () => {
    const { w, deps, ctx } = setup();
    const kept = await w.approved(5);
    await w.service.assign('2027-01-01', kept);
    await runAutopilot(deps, ctx());
    const day = (await w.store.get('DAY', '2027-01-01'))?.data as { entryId: string };
    expect(day.entryId).toBe(kept);
    expect((await w.store.list('DAY')).map((d) => d.date)).toEqual(['2027-01-01', '2027-01-02']);
  });

  it('solo promueve lo que cumple las reglas y no deja dudas', () => {
    const ok = {
      status: 'needs-review',
      candidate: candidateFor(1, {
        rationale: {
          ...candidateFor(1).rationale,
          uncertainty: [RESOLVED_IN_REHEARSAL],
        },
      }),
      notes: goodNotes().notes,
      validation: passing(),
      verification: goodNotes().verification,
    } as ShadowProposal;
    expect(promotable(ok)).toBe(true);
    expect(promotable({ ...ok, candidate: candidateFor(1, { unfamiliar: true }) })).toBe(false);
    expect(
      promotable({
        ...ok,
        validation: { ...passing(), review: [{ rule: 'D-3', code: 'genre', message: 'x' }] },
      }),
    ).toBe(false);
    expect(promotable({ ...ok, status: 'rejected-by-rules' })).toBe(false);
  });
});

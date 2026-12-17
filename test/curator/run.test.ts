import { describe, expect, it } from 'vitest';
import { publishGuide } from '../../src/curator/guide.ts';
import { ScriptedCuratorModel } from '../../src/curator/model.ts';
import { runShadow, type ShadowDependencies } from '../../src/curator/run.ts';
import {
  getShadowRun,
  proposalsForDate,
  ShadowRunConflictError,
  ShadowWriter,
} from '../../src/curator/shadow-store.ts';
import type { Selector } from '../../src/curator/run.ts';
import type { EditorialStore, Write } from '../../src/editorial/store.ts';
import { createEphemerisRepository } from '../../src/ephemeris/repository.ts';
import {
  candidateFor,
  curatorWorld,
  fakeNotes,
  fakeSelector,
  goodNotes,
  guide,
  seedSchedule,
} from '../support/curator.ts';

const NOW = new Date('2027-01-05T12:00:00Z');
const REQUEST = { from: '2027-02-10', to: '2027-02-12', guide: guide() };

async function setup(options: Partial<ShadowDependencies> = {}) {
  const w = curatorWorld();
  await seedSchedule(w);
  const writes: Write[] = [];
  const spy = {
    get: w.store.get.bind(w.store),
    list: w.store.list.bind(w.store),
    transact: async (batch: Write[]) => {
      writes.push(...batch);
      await w.store.transact(batch);
    },
  };
  const model = new ScriptedCuratorModel({ select: [{ ok: true }] });
  const selector = fakeSelector({});
  const notes = fakeNotes();
  const deps: ShadowDependencies = {
    reader: { get: w.store.get.bind(w.store), list: w.store.list.bind(w.store) },
    writer: new ShadowWriter(spy),
    catalog: w.catalog,
    ephemerides: createEphemerisRepository(w.store),
    model,
    selector,
    notes,
    now: () => NOW,
    ...options,
  };
  const snapshot = async () =>
    JSON.stringify([
      await w.store.list('DAY'),
      await w.store.list('ENTRY'),
      await w.store.list('CLAIM'),
      await w.store.list('GUIDE'),
    ]);
  return { w, deps, writes, model, selector, notes, snapshot };
}

describe('shadow run', () => {
  it('writes only SHADOW# items and leaves the schedule untouched (A-7)', async () => {
    const { deps, writes, snapshot, w } = await setup();
    const before = await snapshot();
    const outcome = await runShadow(deps, REQUEST);
    expect(outcome.written).toBe(true);
    expect(outcome.proposals.map((p) => p.status)).toEqual(['proposed', 'proposed', 'proposed']);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((x) => x.type === 'put' && x.item.pk.startsWith('SHADOW#'))).toBe(true);
    expect(await snapshot()).toBe(before);
    // Una propuesta conforme espera a Mati: nada queda aprobado ni asignado por el curador.
    expect(await w.store.get('DAY', '2027-02-10')).toBeNull();
    expect(await w.store.get('DAY', '2027-02-12')).toBeNull();
  });

  it('records what was already scheduled on each date', async () => {
    const { deps, w } = await setup();
    const { proposals } = await runShadow(deps, REQUEST);
    const day = (await w.store.get('DAY', '2027-02-11'))?.data as { entryId: string };
    expect(proposals[1]?.scheduled).toEqual({ entryId: day.entryId, workId: 'wrk_2' });
    expect(proposals[0]?.scheduled).toBeUndefined();
  });

  it('a dry run writes nothing', async () => {
    const { deps, writes } = await setup();
    const outcome = await runShadow({ ...deps, writer: undefined }, REQUEST);
    expect(outcome.written).toBe(false);
    expect(outcome.proposals).toHaveLength(3);
    expect(writes).toHaveLength(0);
  });

  it('replays an identical run without calling the stages or the model', async () => {
    const { deps, selector, notes, model } = await setup();
    const first = await runShadow(deps, REQUEST);
    const calls = model.calls.length;
    const again = await runShadow(deps, REQUEST);
    expect(again.replayed).toBe(true);
    expect(again.run.runId).toBe(first.run.runId);
    expect(again.proposals).toEqual(first.proposals);
    expect(model.calls).toHaveLength(calls);
    expect(selector.seen).toHaveLength(3);
    expect(notes.calls).toBe(3);
  });

  it('refuses to reuse a run id with different input', async () => {
    const { deps } = await setup();
    await runShadow(deps, { ...REQUEST, runId: 'manual' });
    await expect(
      runShadow(deps, { ...REQUEST, to: '2027-02-11', runId: 'manual' }),
    ).rejects.toBeInstanceOf(ShadowRunConflictError);
  });

  it('does not draft notes for a candidate the rules block', async () => {
    const blocked = {
      rulesVersion: 'policy-1.2',
      blocking: [{ rule: 'D-1', code: 'WORK_REPEATED', message: 'repetida' }],
      review: [],
      warnings: [],
      via: 'fake',
    };
    const { deps, notes } = await setup({
      selector: fakeSelector({ '2027-02-10': { validation: blocked } }),
    });
    const { proposals, run } = await runShadow(deps, REQUEST);
    expect(proposals[0]?.status).toBe('rejected-by-rules');
    expect(proposals[0]?.notes).toBeUndefined();
    expect(notes.calls).toBe(2);
    expect(run.metrics.rejectedByRules).toBe(1);
    expect(run.metrics.hardRuleViolations).toBe(0);
  });

  it('marks doubtful proposals for review (A-6, J-1)', async () => {
    const { deps } = await setup({
      selector: fakeSelector({
        '2027-02-10': { candidate: candidateFor(6, { unfamiliar: true }) },
        '2027-02-11': {
          candidate: candidateFor(7, {
            rationale: { ...candidateFor(7).rationale, recognition: [] },
          }),
        },
      }),
    });
    const { proposals, run } = await runShadow(deps, REQUEST);
    expect(proposals.map((p) => p.status)).toEqual(['needs-review', 'needs-review', 'proposed']);
    expect(run.metrics.unfamiliar).toBe(1);
  });

  it('flags notes that verification could not support (A-3)', async () => {
    const flagged = () => ({
      notes: goodNotes().notes,
      verification: {
        findings: [{ kind: 'unsupported-fact' as const, severity: 'block' as const }],
        status: 'flagged' as const,
        confidence: 'low' as const,
      },
    });
    const { deps } = await setup({ notes: fakeNotes(flagged) });
    const { proposals, run } = await runShadow(deps, REQUEST);
    expect(proposals.every((p) => p.status === 'needs-review')).toBe(true);
    expect(run.metrics.unsupportedClaims).toBe(3);
  });

  it('a stage failure leaves the date failed and the run continues', async () => {
    const failing = fakeNotes();
    let n = 0;
    const notes = {
      draft: (...args: Parameters<typeof failing.draft>) => {
        n += 1;
        if (n === 2) return Promise.reject(new Error('modelo caído'));
        return failing.draft(...args);
      },
    };
    const { deps } = await setup({ notes });
    const { proposals, run } = await runShadow(deps, REQUEST);
    expect(proposals.map((p) => p.status)).toEqual(['proposed', 'failed', 'proposed']);
    expect(proposals[1]?.errors[0]).toContain('modelo caído');
    expect(run.metrics.failed).toBe(1);
  });

  it('never sends Spotify data to the model: the call fails and the date too', async () => {
    const leaky = {
      seen: [] as string[],
      async select(_: unknown, env: Parameters<ReturnType<typeof fakeSelector>['select']>[1]) {
        await env.model.complete({
          purpose: 'select',
          promptVersion: env.versions.prompt,
          instructions: 'select',
          input: { link: 'https://open.spotify.com/track/abc' },
          schema: {},
        });
        return { alternatives: [], errors: [] };
      },
    };
    const { deps, model } = await setup({ selector: leaky });
    const { proposals } = await runShadow(deps, REQUEST);
    expect(model.calls).toHaveLength(0);
    expect(proposals.every((p) => p.status === 'failed')).toBe(true);
    expect(proposals[0]?.errors[0]).toMatch(/spotify/i);
  });

  it('uses the active guide and fails without one', async () => {
    const { deps, w } = await setup();
    await expect(runShadow(deps, { from: REQUEST.from, to: REQUEST.to })).rejects.toThrow(/guía/);
    await publishGuide(
      w.store,
      { markdown: guide().markdown, reason: 'primera', actor: 'mati' },
      () => NOW,
    );
    const { run } = await runShadow(deps, { from: REQUEST.from, to: REQUEST.to });
    expect(run.versions.guide).toBe('v1');
    expect(await getShadowRun(w.store, run.runId)).not.toBeNull();
    expect(await proposalsForDate(w.store, '2027-02-12')).toHaveLength(1);
  });

  it('counts model usage in the run metrics', async () => {
    const { deps } = await setup();
    const { run } = await runShadow(deps, REQUEST);
    expect(run.metrics.usage.calls).toBe(3);
    expect(run.metrics.usage.inputTokens).toBeGreaterThan(0);
    expect(run.versions).toMatchObject({ rules: 'policy-1.2', model: 'scripted-model' });
  });

  it('stages get read-only views: forcing the type cannot write (H4-1)', async () => {
    const attempts: string[] = [];
    const sneaky: Selector = {
      async select(_input, env) {
        const store = env.reader as EditorialStore;
        await store
          .transact([
            {
              type: 'put',
              item: { pk: 'TRACK', date: '2027-02-10', version: 1 },
              expect: 'absent',
            },
          ])
          .catch(() => attempts.push('store'));
        await env.catalog
          .commit({ xrefs: [{ key: 'review#probe', target: 'wrk_1' }] })
          .catch(() => attempts.push('catalog'));
        return { alternatives: [], errors: ['sin candidata'] };
      },
    };
    const { deps, w, snapshot } = await setup({ selector: sneaky, writer: undefined });
    const before = await snapshot();
    await runShadow(deps, REQUEST);
    expect(attempts).toEqual(['store', 'catalog', 'store', 'catalog', 'store', 'catalog']);
    expect(await w.store.get('TRACK', '2027-02-10')).toBeNull();
    expect(await w.catalog.getXref('review#probe')).toBeNull();
    expect(await snapshot()).toBe(before);
  });

  it('resumes a cut run from what was stored, without calling the model again (H4-3)', async () => {
    const { deps, model, selector } = await setup();
    const real = deps.writer!;
    let batches = 0;
    const cut = {
      transact: async (writes: Write[]) => {
        batches += 1;
        if (writes.some((x) => x.type === 'put' && x.item.pk === 'SHADOW#RUN'))
          throw new Error('corte');
        await real.transact(writes);
      },
    } as ShadowWriter;
    await expect(runShadow({ ...deps, writer: cut }, REQUEST)).rejects.toThrow('corte');
    expect(batches).toBe(2);
    const calls = model.calls.length;
    const resumed = await runShadow(deps, REQUEST);
    expect(resumed.resumed).toBe(3);
    expect(resumed.written).toBe(true);
    expect(model.calls).toHaveLength(calls);
    expect(selector.seen).toHaveLength(3);
    expect(resumed.run.metrics.proposed).toBe(3);
    expect(resumed.run.metrics.usage.calls).toBe(0);
  });
});

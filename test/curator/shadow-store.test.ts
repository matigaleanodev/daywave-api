import { describe, expect, it } from 'vitest';
import {
  getShadowRun,
  proposalsForDate,
  recordShadowRun,
  SHADOW_RUN_PARTITION,
  ShadowBoundaryError,
  ShadowRunConflictError,
  ShadowWriter,
} from '../../src/curator/shadow-store.ts';
import type { ShadowProposal, ShadowRun } from '../../src/curator/types.ts';
import { PROMPT_VERSION, SHADOW_SCHEMA_VERSION } from '../../src/curator/types.ts';
import { InMemoryEditorialStore } from '../../src/editorial/store.ts';
import { RULES_VERSION } from '../../src/editorial/types.ts';

const versions = { rules: RULES_VERSION, guide: 'v1', prompt: PROMPT_VERSION, model: 'fake' };

const run = (inputHash = 'hash-a'): ShadowRun => ({
  runId: 'run-1',
  inputHash,
  from: '2027-02-10',
  to: '2027-02-11',
  startedAt: '2027-01-05T00:00:00.000Z',
  finishedAt: '2027-01-05T00:01:00.000Z',
  trigger: 'command',
  versions,
  metrics: {
    dates: 2,
    proposed: 0,
    needsReview: 0,
    rejectedByRules: 0,
    failed: 2,
    hardRuleViolations: 0,
    blockedChoices: 0,
    unsupportedClaims: 0,
    redrafts: 0,
    exploration: 0,
    unfamiliar: 0,
    withEphemeris: 0,
    usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
  },
  schemaVersion: SHADOW_SCHEMA_VERSION,
});

const proposal = (date: string): ShadowProposal => ({
  runId: 'run-1',
  date,
  status: 'failed',
  alternatives: [],
  errors: ['sin candidata'],
  versions,
});

/** Un competidor que guardó las propuestas de la corrida pero todavía no la cerró. */
const recordShadowRunProposalsOnly = (
  store: InMemoryEditorialStore,
  writer: ShadowWriter,
  proposals: ShadowProposal[],
  inputHash = 'hash-a',
) =>
  writer.transact(
    proposals.map((p) => ({
      type: 'put' as const,
      item: {
        pk: `SHADOW#${p.date}`,
        date: p.runId,
        version: 1,
        data: { inputHash, schemaVersion: SHADOW_SCHEMA_VERSION, record: p },
      },
      expect: 'absent' as const,
    })),
  );

describe('shadow writer', () => {
  const store = new InMemoryEditorialStore();
  const writer = new ShadowWriter(store);
  const item = (pk: string) => ({ pk, date: 'x', version: 1, data: {} });

  it('refuses anything outside SHADOW#', async () => {
    for (const pk of ['DAY', 'ENTRY', 'CLAIM', 'GUIDE', 'shadow#2027-02-10']) {
      await expect(
        writer.transact([{ type: 'put', item: item(pk), expect: 'absent' }]),
      ).rejects.toBeInstanceOf(ShadowBoundaryError);
    }
  });

  it('refuses deletes and overwrites', async () => {
    await expect(
      writer.transact([{ type: 'delete', key: { pk: 'SHADOW#2027-02-10', date: 'x' } }]),
    ).rejects.toBeInstanceOf(ShadowBoundaryError);
    await expect(
      writer.transact([{ type: 'put', item: item('SHADOW#2027-02-10'), expect: 1 }]),
    ).rejects.toBeInstanceOf(ShadowBoundaryError);
    expect(await store.get('SHADOW#2027-02-10', 'x')).toBeNull();
  });
});

describe('recording a shadow run', () => {
  it('stores proposals by date and the run last', async () => {
    const store = new InMemoryEditorialStore();
    const result = await recordShadowRun(store, new ShadowWriter(store), run(), [
      proposal('2027-02-10'),
      proposal('2027-02-11'),
    ]);
    expect(result.replayed).toBe(false);
    expect(await getShadowRun(store, 'run-1')).toMatchObject({ inputHash: 'hash-a' });
    expect(await proposalsForDate(store, '2027-02-11')).toEqual([proposal('2027-02-11')]);
  });

  it('replays the same input and refuses a different one', async () => {
    const store = new InMemoryEditorialStore();
    const writer = new ShadowWriter(store);
    await recordShadowRun(store, writer, run(), [proposal('2027-02-10')]);
    const again = await recordShadowRun(store, writer, run(), [proposal('2027-02-10')]);
    expect(again.replayed).toBe(true);
    await expect(
      recordShadowRun(store, writer, run('hash-b'), [proposal('2027-02-10')]),
    ).rejects.toBeInstanceOf(ShadowRunConflictError);
  });

  it('resumes a run that was cut after some proposals', async () => {
    const store = new InMemoryEditorialStore();
    const writer = new ShadowWriter(store);
    let calls = 0;
    const flaky = {
      transact: async (writes: Parameters<ShadowWriter['transact']>[0]) => {
        calls += 1;
        if (writes.some((w) => w.type === 'put' && w.item.pk === SHADOW_RUN_PARTITION)) {
          throw new Error('corte');
        }
        await writer.transact(writes);
      },
    } as ShadowWriter;
    await expect(
      recordShadowRun(store, flaky, run(), [proposal('2027-02-10'), proposal('2027-02-11')]),
    ).rejects.toThrow('corte');
    expect(calls).toBe(2);
    expect(await getShadowRun(store, 'run-1')).toBeNull();
    const resumed = await recordShadowRun(store, writer, run(), [
      proposal('2027-02-10'),
      proposal('2027-02-11'),
    ]);
    expect(resumed.replayed).toBe(false);
    expect(await getShadowRun(store, 'run-1')).not.toBeNull();
  });

  it('finishes the run when an equal concurrent run is still writing its proposals', async () => {
    const store = new InMemoryEditorialStore();
    const writer = new ShadowWriter(store);
    const proposals = [proposal('2027-02-10'), proposal('2027-02-11')];
    let raced = false;
    const racing = {
      transact: async (writes: Parameters<ShadowWriter['transact']>[0]) => {
        if (!raced) {
          raced = true;
          // El competidor guardó las propuestas antes que nosotros y todavía no cerró la corrida.
          await recordShadowRunProposalsOnly(store, writer, proposals);
        }
        await writer.transact(writes);
      },
    } as ShadowWriter;
    const result = await recordShadowRun(store, racing, run(), proposals);
    expect(result.run.inputHash).toBe('hash-a');
    expect(await getShadowRun(store, 'run-1')).toMatchObject({ inputHash: 'hash-a' });
    expect(await proposalsForDate(store, '2027-02-10')).toHaveLength(1);
  });

  it('still refuses a different input found while racing', async () => {
    const store = new InMemoryEditorialStore();
    const writer = new ShadowWriter(store);
    let raced = false;
    const racing = {
      transact: async (writes: Parameters<ShadowWriter['transact']>[0]) => {
        if (!raced) {
          raced = true;
          await recordShadowRunProposalsOnly(store, writer, [proposal('2027-02-10')], 'hash-b');
        }
        await writer.transact(writes);
      },
    } as ShadowWriter;
    await expect(
      recordShadowRun(store, racing, run(), [proposal('2027-02-10')]),
    ).rejects.toBeInstanceOf(ShadowRunConflictError);
  });

  it('rejects invalid run ids and foreign proposals', async () => {
    const store = new InMemoryEditorialStore();
    const writer = new ShadowWriter(store);
    await expect(
      recordShadowRun(store, writer, { ...run(), runId: 'a/b' }, []),
    ).rejects.toBeInstanceOf(ShadowBoundaryError);
    await expect(
      recordShadowRun(store, writer, run(), [{ ...proposal('2027-02-10'), runId: 'other' }]),
    ).rejects.toBeInstanceOf(ShadowBoundaryError);
  });
});

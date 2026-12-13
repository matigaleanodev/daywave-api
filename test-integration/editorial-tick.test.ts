import { describe, expect, it } from 'vitest';
import { createAlertService, type AlertMessage } from '../src/editorial/alerts.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';
import {
  runEditorialTick,
  setTickEnabled,
  tickStatus,
  type EditorialTickStep,
  type TickDependencies,
} from '../src/editorial/tick.ts';
import { createTimeBudget } from '../src/shared/time-budget.ts';
import { EDITORIAL_MARKER } from '../src/tracks/legacy-guard.ts';
import { snapshotTable } from './support/aws.ts';
import { useTables } from './support/fixtures.ts';

const newTable = useTables();
const NOW = new Date('2027-01-09T23:00:00Z');

async function world({ active = true, enabled = true } = {}) {
  const { client, tableName } = await newTable();
  const store = new DynamoEditorialStore(client, tableName);
  if (active) {
    await store.transact([
      { type: 'put', item: { ...EDITORIAL_MARKER, version: 1, data: {} }, expect: 'absent' },
    ]);
  }
  if (enabled) await setTickEnabled(store, true, { reason: 'prueba', write: true });
  const sent: AlertMessage[] = [];
  const deps = (steps: EditorialTickStep[], id: string): TickDependencies => ({
    store,
    alerts: createAlertService({ store, now: () => NOW }),
    notifier: { publish: (m) => (sent.push(m), Promise.resolve()) },
    steps,
    budget: createTimeBudget({ deadlineMs: Date.now() + 300_000, reserveMs: 0 }),
    lockTtlMs: 360_000,
    now: () => NOW,
    newId: () => id,
  });
  return { client, tableName, store, sent, deps };
}

describe('tick editorial sobre DynamoDB Local', () => {
  it('en una tabla sin carga inicial no escribe nada, aunque el Scheduler lo invoque', async () => {
    const { client, tableName, deps } = await world({ active: false, enabled: false });
    let ran = false;
    const step: EditorialTickStep = {
      name: 'close',
      run: () => ((ran = true), Promise.resolve({ status: 'ok' })),
    };
    expect((await runEditorialTick(deps([step], 'a'))).status).toBe('inactive');
    expect(ran).toBe(false);
    expect(await snapshotTable(client, tableName)).toEqual([]);
  });

  it('dos ticks a la vez: uno corre y el otro termina ocupado', async () => {
    const { store, deps } = await world();
    let runs = 0;
    const step: EditorialTickStep = {
      name: 'bank',
      run: async () => {
        runs += 1;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { status: 'ok' };
      },
    };
    const reports = await Promise.all([
      runEditorialTick(deps([step], 'a')),
      runEditorialTick(deps([step], 'b')),
    ]);
    expect(reports.map((r) => r.status).sort()).toEqual(['busy', 'completed']);
    expect(runs).toBe(1);
    expect(await tickStatus(store, NOW)).toMatchObject({
      locked: false,
      lastRun: { status: 'completed' },
    });
  });

  it('la misma incidencia desde varios ticks y en paralelo: un aviso y un solo ítem', async () => {
    const { client, tableName, sent, deps } = await world();
    const gap: EditorialTickStep = {
      name: 'revalidate',
      run: async (ctx) => {
        await Promise.all(
          [1, 2, 3].map(() =>
            ctx.alerts.raise({
              kind: 'schedule-gap',
              key: 'schedule-gap#2027-01-12',
              level: 'decision',
              summary: 'El 2027-01-12 no tiene canción',
              date: '2027-01-12',
            }),
          ),
        );
        return { status: 'ok' };
      },
    };
    for (const id of ['a', 'b', 'c']) await runEditorialTick(deps([gap], id));
    expect(sent).toHaveLength(1);
    const alerts = (await snapshotTable(client, tableName)).filter((i) => i.pk === 'ALERT');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      date: 'schedule-gap#2027-01-12',
      data: { status: 'open', notification: { pending: false, count: 1 } },
    });
  });
});

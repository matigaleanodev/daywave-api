import { describe, expect, it } from 'vitest';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import type { CatalogRepository } from '../src/catalog/repository.ts';
import { createAlertService, type AlertMessage } from '../src/editorial/alerts.ts';
import { createAvailabilityStep } from '../src/editorial/bank-steps.ts';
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
import { BEFORE_LAUNCH, editorial, work } from '../test/support/editorial.ts';
import {
  available,
  expectNoSpotify,
  failure,
  fakeResolver,
  notFound,
  putLink,
} from '../test/editorial/support/playback.ts';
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

  it('el control de disponibilidad confirma la caída, avisa y no deja datos de Spotify en la tabla', async () => {
    const { client, tableName, store, sent } = await world();
    const catalog = new DynamoCatalogRepository(client, tableName);
    await catalog.commit({ works: [work(1), work(2)] });
    const clock = { now: BEFORE_LAUNCH };
    const w = editorial(store, catalog as CatalogRepository, clock);
    const ids = [await w.approved(1, { link: false }), await w.approved(2, { link: false })];
    await putLink(store, 'rec_1');
    await putLink(store, 'rec_2');
    await w.service.assign('2027-01-04', ids[0]!);
    await w.service.assign('2027-01-05', ids[1]!);
    const resolver = fakeResolver({
      byTitle: { 'Tema 1': [notFound, notFound], 'Tema 2': [failure('auth'), available(2)] },
    });
    const step = createAvailabilityStep({ store, catalog, resolver });
    const tick = async (iso: string, id: string) => {
      const now = new Date(iso);
      return runEditorialTick({
        store,
        alerts: createAlertService({ store, now: () => now }),
        notifier: { publish: (m) => (sent.push(m), Promise.resolve()) },
        steps: [step],
        budget: createTimeBudget({ deadlineMs: Date.now() + 300_000, reserveMs: 0 }),
        lockTtlMs: 360_000,
        now: () => now,
        newId: () => id,
      });
    };
    await tick('2027-01-01T10:30:00Z', 'a');
    await tick('2027-01-01T11:40:00Z', 'b');
    expect(await store.get('TRACK', '2027-01-04')).toBeNull();
    const alerts = (await snapshotTable(client, tableName))
      .filter((i) => i.pk === 'ALERT')
      .map((i) => [i.date, (i.data as { status: string }).status]);
    // El rechazo de credenciales se avisó y se cerró cuando el reintento respondió.
    expect(alerts.sort()).toEqual([
      ['link-check-failed#auth', 'resolved'],
      ['link-unavailable#2027-01-04', 'open'],
    ]);
    expect(sent.length).toBeGreaterThan(0);
    expectNoSpotify(sent);
    expectNoSpotify(await snapshotTable(client, tableName));
  });
});

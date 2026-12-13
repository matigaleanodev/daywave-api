import { describe, expect, it } from 'vitest';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import type { CatalogRepository } from '../src/catalog/repository.ts';
import { createContingency } from '../src/editorial/contingency.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';
import type { EditorialStore } from '../src/editorial/store.ts';
import { protectionStatus, recordClose, setCloseConfig } from '../src/editorial/weekly-close.ts';
import { lastScheduledClose, DEFAULT_CLOSE_CONFIG } from '../src/editorial/weekly-close.ts';
import { editorial, work } from '../test/support/editorial.ts';
import { useTables } from './support/fixtures.ts';

const newTable = useTables();
const AFTER_CLOSE = new Date('2027-02-06T23:30:00Z');
const FIRM = '2027-02-10';

async function world(n: number) {
  const { client, tableName } = await newTable();
  const catalog = new DynamoCatalogRepository(client, tableName);
  for (let i = 1; i <= n; i += 1) await catalog.commit({ works: [work(i)] });
  const store = new DynamoEditorialStore(client, tableName);
  const clock = { now: new Date('2026-12-12T12:00:00Z') };
  const w = editorial(store, catalog as CatalogRepository, clock);
  const ids: string[] = [];
  for (let i = 1; i <= n; i += 1) ids.push(await w.approved(i));
  const contingency = () =>
    createContingency({ store, service: w.service, catalog, now: () => clock.now });
  return { ...w, store, clock, ids, contingency };
}

async function setBank(store: EditorialStore, entryIds: string[]) {
  const current = await store.get('BANK', 'current');
  await store.transact([
    {
      type: 'put',
      item: {
        pk: 'BANK',
        date: 'current',
        version: (current?.version ?? 0) + 1,
        data: { entryIds },
      },
      expect: current?.version ?? 'absent',
    },
  ]);
}

describe('cierre semanal y contingencia sobre DynamoDB Local', () => {
  it('registra el cierre una sola vez aunque dos procesos lo intenten a la vez', async () => {
    const { store } = await world(0);
    const close = lastScheduledClose(AFTER_CLOSE, DEFAULT_CLOSE_CONFIG);
    const results = await Promise.all([
      recordClose(store, close, { kept: 7 }, AFTER_CLOSE),
      recordClose(store, close, { kept: 7 }, AFTER_CLOSE),
    ]);
    expect(results.sort()).toEqual(['already', 'recorded']);
    expect((await store.list('JOB')).map((j) => j.date)).toEqual(['CLOSE#2027-02-08']);
    const status = await protectionStatus({ store, now: AFTER_CLOSE });
    expect(status).toMatchObject({ protectedThrough: '2027-02-14', lastClose: { recorded: true } });
  });

  it('guarda el horario del cierre y lo aplica desde el próximo cierre', async () => {
    const { store } = await world(0);
    await setCloseConfig(store, { weekday: 0, time: '05:00' }, AFTER_CLOSE, 'prueba');
    const status = await protectionStatus({ store, now: AFTER_CLOSE });
    expect(status.config).toEqual({ ...DEFAULT_CLOSE_CONFIG, weekday: 0, time: '05:00' });
    expect(status.protectedThrough).toBe('2027-02-07');
  });

  it('reemplaza desde el banco en la misma transacción y es idempotente', async () => {
    const w = await world(3);
    await w.service.assign(FIRM, w.ids[0]!);
    await setBank(w.store, [w.ids[1]!, w.ids[2]!]);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    w.clock.now = AFTER_CLOSE;
    const outcome = await w.contingency().resolve(FIRM);
    expect(outcome).toMatchObject({ action: 'replaced', step: 2, to: w.ids[1] });
    expect((await w.store.get('BANK', 'current'))?.data).toEqual({ entryIds: [w.ids[2]] });
    expect(await w.contingency().resolve(FIRM)).toMatchObject({ action: 'kept' });
    expect((await w.store.list('CLAIM')).map((c) => c.date)).toEqual(['work#2027#wrk_2']);
  });

  it('dos contingencias simultáneas sobre la misma fecha no duplican ni pierden reservas', async () => {
    const w = await world(3);
    await w.service.assign(FIRM, w.ids[0]!);
    await setBank(w.store, [w.ids[1]!, w.ids[2]!]);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    w.clock.now = AFTER_CLOSE;
    const results = await Promise.all([
      w.contingency().resolve(FIRM),
      w.contingency().resolve(FIRM),
    ]);
    expect(results.filter((r) => r.action === 'replaced').length).toBeGreaterThanOrEqual(1);
    const day = (await w.store.get('DAY', FIRM))?.data as { entryId: string };
    const bank = ((await w.store.get('BANK', 'current'))?.data as { entryIds: string[] }).entryIds;
    expect(bank).not.toContain(day.entryId);
    expect(bank.length + 1).toBe(2);
    expect(await w.store.list('CLAIM')).toHaveLength(1);
  });
});

/**
 * Efemérides sobre DynamoDB Local (sesión 08): identidad sin duplicados con ingestas simultáneas,
 * reservas de fecha sin proyección pública y liberación por contradicción sin avisos repetidos.
 * Sin proveedores reales: las observaciones y la reverificación son dobles.
 */
import { describe, expect, it } from 'vitest';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import type { CatalogRepository } from '../src/catalog/repository.ts';
import { createAlertService } from '../src/editorial/alerts.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';
import {
  createReserveStep,
  createReverifyStep,
  type RecheckOutcome,
} from '../src/editorial/ephemeris-steps.ts';
import type { TickContext } from '../src/editorial/tick.ts';
import type { Day } from '../src/editorial/types.ts';
import { EPHEMERIS_ID_PARTITION, EPHEMERIS_PARTITION } from '../src/ephemeris/model.ts';
import { createEphemerisService, type Observation } from '../src/ephemeris/service.ts';
import type { TimeBudget } from '../src/shared/time-budget.ts';
import { EDITORIAL_MARKER } from '../src/tracks/legacy-guard.ts';
import { seedEphemeris, verifiedEphemeris } from '../test/support/ephemeris-editorial.ts';
import { makeSource } from '../test/support/ephemeris.ts';
import { editorial, work, type WorkSpec } from '../test/support/editorial.ts';
import { snapshotTable } from './support/aws.ts';
import { useTables } from './support/fixtures.ts';

const newTable = useTables();
const DATE = '2027-05-21';
const NEAR = '2027-05-11';

async function world(specs: WorkSpec[] = [{}, {}, {}]) {
  const { client, tableName } = await newTable();
  const catalog = new DynamoCatalogRepository(client, tableName);
  for (const [index, spec] of specs.entries())
    await catalog.commit({ works: [work(index + 1, spec)] });
  const store = new DynamoEditorialStore(client, tableName);
  await store.transact([
    {
      type: 'put',
      item: { ...EDITORIAL_MARKER, version: 1, data: { activatedAt: 'x' } },
      expect: 'absent',
    },
  ]);
  const clock = { now: new Date('2027-04-15T12:00:00Z') };
  const w = editorial(store, catalog as CatalogRepository, clock);
  const ephemerides = createEphemerisService({ store, catalog, now: () => clock.now });
  const alerts = createAlertService({ store, now: () => clock.now });
  let answer: RecheckOutcome = 'confirmed';
  const ctx = (): TickContext => ({
    now: clock.now,
    tickId: 't',
    budget: { ensure: () => undefined, remainingMs: () => 250_000 } as unknown as TimeBudget,
    alerts,
    log: () => undefined,
  });
  const reverify = createReverifyStep({
    store,
    service: w.service,
    repository: ephemerides.repository,
    ephemerides,
    recheck: () => Promise.resolve({ outcome: answer }),
  });
  const reserve = createReserveStep({
    store,
    service: w.service,
    repository: ephemerides.repository,
  });
  return {
    ...w,
    client,
    tableName,
    store,
    clock,
    ephemerides,
    alerts,
    answer: (outcome: RecheckOutcome) => (answer = outcome),
    reverify: () => reverify.run(ctx()),
    reserve: () => reserve.run(ctx()),
    day: async (date: string) => (await store.get('DAY', date))?.data as Day | undefined,
    open: async (kind: string) => (await alerts.list()).filter((a) => a.kind === kind),
    items: async (...pks: string[]) =>
      (await snapshotTable(client, tableName)).filter((i) => pks.includes(String(i.pk))),
  };
}

/** Aniversario de `wrk_<n>` como lo ve el recopilador: MusicBrainz y Wikidata coinciden. */
function observation(n: number): Observation {
  return {
    kind: 'work-anniversary',
    subject: { workId: `wrk_${n}` },
    label: `Aniversario de Tema ${n}`,
    value: { year: 1997, month: 5, day: 21, precision: 'day' },
    recurrence: 'annual',
    entities: { artistIds: [], workIds: [`wrk_${n}`], musicbrainz: [], wikidata: [] },
    sources: [makeSource(), makeSource({ provider: 'wikidata' })],
    assessment: { outcome: 'agree', reasons: [] },
  };
}

describe('efemérides sobre DynamoDB Local', () => {
  it('dos ingestas simultáneas del mismo acontecimiento dejan un solo registro', async () => {
    const w = await world();
    const command = (id: string) => ({ requestId: id, reason: 'recopilación de prueba' });
    const results = await Promise.allSettled([
      w.ephemerides.ingest([observation(1)], command('ephc_test_a')),
      w.ephemerides.ingest([observation(1)], command('ephc_test_b')),
    ]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    await w.ephemerides.ingest([observation(1)], command('ephc_test_c'));
    expect(await w.items(EPHEMERIS_PARTITION)).toHaveLength(1);
    expect(await w.items(EPHEMERIS_ID_PARTITION)).toHaveLength(1);
  });

  it('la recopilación no toca la programación ni el catálogo', async () => {
    const w = await world();
    await w.service.assign(NEAR, await w.approved(1));
    const before = await w.items('DAY', 'TRACK', 'ENTRY', 'WORK', 'CATART', 'XREF', 'EXTRA');
    await w.ephemerides.ingest([observation(1), observation(2)], {
      requestId: 'ephc_test_prog',
      reason: 'recopilación de prueba',
    });
    expect(await w.items('DAY', 'TRACK', 'ENTRY', 'WORK', 'CATART', 'XREF', 'EXTRA')).toEqual(
      before,
    );
  });

  it('una P1 verificada reserva una fecha libre sin proyección y respeta la ocupada', async () => {
    const w = await world();
    const taken = await w.approved(1);
    await w.service.assign(DATE, taken);
    const free = await seedEphemeris(
      w.store,
      verifiedEphemeris(2, {
        day: 22,
        sources: verifiedEphemeris(2).sources.map((s) => ({
          ...s,
          value: { ...s.value, day: 22 },
        })),
      }),
    );
    const busy = await seedEphemeris(w.store, verifiedEphemeris(3));
    w.clock.now = new Date('2027-05-01T12:00:00Z'); // dentro de la ventana de 30 días
    const result = await w.reserve();
    expect(result.counts).toMatchObject({ reserved: 1, taken: 1 });
    expect((await w.day('2027-05-22'))?.reservedFor).toEqual([free.id]);
    expect((await w.day(DATE))?.entryId).toBe(taken);
    expect((await w.day(DATE))?.reservedFor).toBeUndefined();
    expect((await w.projected()).map((t) => t.date)).toEqual([DATE]);
    expect(await w.items('EXTRA')).toEqual([]);
    expect(busy.id).not.toBe(free.id);
  });

  it('una contradicción libera la reserva una sola vez y avisa una sola vez', async () => {
    const w = await world();
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    await w.service.reserveDate(DATE, eph.id);
    w.answer('contradicted');
    w.clock.now = new Date('2027-05-07T12:00:00Z');
    expect((await w.reverify()).counts).toMatchObject({ invalidated: 1, released: 1 });
    expect((await w.day(DATE))?.reservedFor).toBeUndefined();
    const alerts = (await w.alerts.list({ status: 'all' })).length;
    w.clock.now = new Date('2027-05-07T13:00:00Z');
    await w.reverify();
    await w.reserve();
    expect((await w.alerts.list({ status: 'all' })).length).toBe(alerts);
    expect(await w.open('reservation-released')).toHaveLength(1);
    expect(await w.items('TRACK')).toEqual([]);
  });
});

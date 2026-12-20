/**
 * Banco de siete respaldos sobre DynamoDB Local: la contingencia recorre los respaldos en su orden,
 * resolviendo cada uno en el momento con un resolvedor simulado (nunca Spotify). Las fallas
 * técnicas no consumen respaldos y el banco agotado abre un aviso crítico. El control global de
 * `deleteTestTable` falla si alguna tabla queda con datos de Spotify.
 */
import { describe, expect, it } from 'vitest';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import type { CatalogRepository } from '../src/catalog/repository.ts';
import { createAlertService } from '../src/editorial/alerts.ts';
import { createContingency } from '../src/editorial/contingency.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';
import type { Resolution } from '../src/links/playback.ts';
import { editorial, work } from '../test/support/editorial.ts';
import {
  ambiguous,
  available,
  expectNoSpotify,
  failure,
  fakeResolver,
  notFound,
  notPlayable,
  putLink,
  recordWrites,
  setAvailability,
} from '../test/editorial/support/playback.ts';
import { useTables } from './support/fixtures.ts';

const newTable = useTables();
const AFTER_CLOSE = new Date('2027-02-06T23:30:00Z');
const FIRM = '2027-02-10';
/** Titular (obra 1) y siete respaldos (obras 2 a 8), en ese orden. */
const RESERVES = 7;

async function world(byTitle: Record<string, Resolution | Resolution[]> = {}) {
  const resolver = fakeResolver({ byTitle });
  const { client, tableName } = await newTable();
  const catalog = new DynamoCatalogRepository(client, tableName);
  for (let n = 1; n <= RESERVES + 1; n += 1) await catalog.commit({ works: [work(n)] });
  const store = new DynamoEditorialStore(client, tableName);
  const clock = { now: new Date('2026-12-12T12:00:00Z') };
  const w = editorial(store, catalog as CatalogRepository, clock);
  const ids: string[] = [];
  for (let n = 1; n <= RESERVES + 1; n += 1) {
    ids.push(await w.approved(n, { link: false }));
    await putLink(store, `rec_${n}`);
  }
  const [holder, ...bank] = ids as [string, ...string[]];
  await w.service.assign(FIRM, holder);
  await store.transact([
    {
      type: 'put',
      item: { pk: 'BANK', date: 'current', version: 1, data: { entryIds: bank } },
      expect: 'absent',
    },
  ]);
  clock.now = AFTER_CLOSE;
  // Titular confirmado como no disponible (dos negativas): la fecha firme necesita el banco.
  await setAvailability(store, 'rec_1', 'unavailable');
  const written = recordWrites(store);
  const contingency = createContingency({
    store,
    service: w.service,
    catalog,
    resolver,
    now: () => clock.now,
  });
  const alerts = createAlertService({ store, now: () => clock.now });
  const bankIds = async () =>
    ((await store.get('BANK', 'current'))?.data as { entryIds: string[] }).entryIds;
  const dayEntry = async () =>
    ((await store.get('DAY', FIRM))?.data as { entryId: string }).entryId;
  const openAlerts = async () =>
    (await alerts.list())
      .filter((alert) => alert.status === 'open')
      .map(({ key, level }) => ({ key, level }));
  return {
    ...w,
    store,
    resolver,
    contingency,
    alerts,
    holder,
    bank,
    bankIds,
    dayEntry,
    openAlerts,
    written,
  };
}

const tema = (n: number) => `Tema ${n}`;

describe('banco de siete respaldos sobre DynamoDB Local', () => {
  it('usa el respaldo 1 cuando el titular no está disponible', async () => {
    const w = await world();
    const outcome = await w.contingency.resolve(FIRM);
    expect(outcome).toMatchObject({ action: 'replaced', step: 2, position: 1, to: w.bank[0] });
    expect(w.resolver.calls.map((q) => q.title)).toEqual([tema(2)]);
    expect(await w.dayEntry()).toBe(w.bank[0]);
    expect(await w.bankIds()).toEqual(w.bank.slice(1));
    expect((await w.openAlerts()).map((a) => a.key)).not.toContain(`bank-exhausted#${FIRM}`);
    expectNoSpotify(w.written);
  });

  it('usa el respaldo 4 tras descartar los tres primeros, que siguen en el banco', async () => {
    const w = await world({ [tema(2)]: notFound, [tema(3)]: ambiguous, [tema(4)]: notPlayable });
    const outcome = await w.contingency.resolve(FIRM);
    expect(outcome).toMatchObject({ action: 'replaced', step: 2, position: 4, to: w.bank[3] });
    expect(w.resolver.calls.map((q) => q.title)).toEqual([tema(2), tema(3), tema(4), tema(5)]);
    expect(outcome.discarded?.map((d) => [d.position, d.verdict])).toEqual([
      [1, 'unavailable'],
      [2, 'ambiguous'],
      [3, 'unavailable'],
    ]);
    expect(await w.dayEntry()).toBe(w.bank[3]);
    // Solo se consume el respaldo usado: los descartados quedan en su lugar.
    expect(await w.bankIds()).toEqual([...w.bank.slice(0, 3), ...w.bank.slice(4)]);
    const events = (await w.store.list('EVENT#2027')).map((e) => e.data as Record<string, unknown>);
    const checked = events.find((e) => e.action === 'availability-checked');
    expect(checked?.after).toMatchObject({ used: { step: 2, position: 4, entryId: w.bank[3] } });
    expectNoSpotify(w.written);
  });

  it('usa el respaldo 7, el último, saltando uno ya confirmado como no disponible', async () => {
    const w = await world({
      [tema(2)]: notFound,
      [tema(3)]: ambiguous,
      [tema(4)]: notPlayable,
      [tema(6)]: notFound,
      [tema(7)]: ambiguous,
    });
    await setAvailability(w.store, 'rec_5', 'unavailable');
    const outcome = await w.contingency.resolve(FIRM);
    expect(outcome).toMatchObject({ action: 'replaced', step: 2, position: 7, to: w.bank[6] });
    // El respaldo 4 (obra 5) no se vuelve a consultar: su indisponibilidad ya estaba confirmada.
    expect(w.resolver.calls.map((q) => q.title)).toEqual([
      tema(2),
      tema(3),
      tema(4),
      tema(6),
      tema(7),
      tema(8),
    ]);
    expect(outcome.discarded?.find((d) => d.position === 4)).toMatchObject({
      verdict: 'unavailable',
      source: 'stored',
    });
    expect(await w.dayEntry()).toBe(w.bank[6]);
    expect(await w.bankIds()).toEqual(w.bank.slice(0, 6));
    expect((await w.openAlerts()).map((a) => a.key)).not.toContain(`bank-exhausted#${FIRM}`);
    expectNoSpotify(w.written);
  });

  it('una falla técnica no consume respaldos ni cambia la fecha; al reintentar usa el mismo', async () => {
    const w = await world({ [tema(2)]: notFound, [tema(3)]: [failure('timeout'), available(3)] });
    const stopped = await w.contingency.resolve(FIRM);
    expect(stopped).toMatchObject({
      action: 'none',
      reason: 'falla-tecnica',
      technical: 'timeout',
    });
    expect(await w.dayEntry()).toBe(w.holder);
    expect(await w.bankIds()).toEqual(w.bank);
    expect(await w.openAlerts()).toContainEqual({
      key: `contingency-check-failed#${FIRM}`,
      level: 'operational',
    });

    const outcome = await w.contingency.resolve(FIRM);
    expect(outcome).toMatchObject({ action: 'replaced', step: 2, position: 2, to: w.bank[1] });
    expect(await w.bankIds()).toEqual([w.bank[0], ...w.bank.slice(2)]);
    expect((await w.openAlerts()).map((a) => a.key)).not.toContain(
      `contingency-check-failed#${FIRM}`,
    );
    expectNoSpotify(w.written);
  });

  it('un 429 corta la recorrida sin consumir respaldos ni abrir avisos de falla', async () => {
    const w = await world({ [tema(2)]: failure('rate-limited', 60_000) });
    const stopped = await w.contingency.resolve(FIRM);
    expect(stopped).toMatchObject({ action: 'none', reason: 'falla-tecnica' });
    expect(w.resolver.calls).toHaveLength(1);
    expect(await w.dayEntry()).toBe(w.holder);
    expect(await w.bankIds()).toEqual(w.bank);
    expect(await w.openAlerts()).toEqual([]);
  });

  it('con los siete respaldos descartados abre el aviso crítico y conserva la fecha y el banco', async () => {
    const results: Record<string, Resolution> = {};
    for (let n = 2; n <= RESERVES + 1; n += 1) results[tema(n)] = n % 2 ? ambiguous : notFound;
    const w = await world(results);
    const outcome = await w.contingency.resolve(FIRM);
    expect(outcome).toMatchObject({
      action: 'none',
      step: 4,
      reason: 'sin-alternativa',
      bankExhausted: true,
    });
    expect(outcome.discarded?.filter((d) => d.step === 2).map((d) => d.position)).toEqual([
      1, 2, 3, 4, 5, 6, 7,
    ]);
    expect(await w.dayEntry()).toBe(w.holder);
    expect(await w.bankIds()).toEqual(w.bank);
    expect(await w.openAlerts()).toContainEqual({
      key: `bank-exhausted#${FIRM}`,
      level: 'critical',
    });
    const alert = (await w.alerts.list()).find((a) => a.key === `bank-exhausted#${FIRM}`);
    expect(alert?.detail).toMatchObject({ unavailable: 4, ambiguous: 3 });
    expectNoSpotify(w.written);

    // Si después aparece un respaldo disponible, el aviso se cierra al usarlo.
    w.resolver.calls.length = 0;
    delete results[tema(5)];
    const recovered = await w.contingency.resolve(FIRM);
    expect(recovered).toMatchObject({ action: 'replaced', step: 2, position: 4 });
    expect((await w.openAlerts()).map((a) => a.key)).not.toContain(`bank-exhausted#${FIRM}`);
  });
});

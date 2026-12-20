import { describe, expect, it } from 'vitest';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import type { CatalogRepository } from '../src/catalog/repository.ts';
import {
  availabilityOf,
  createAvailabilityService,
  extendSpotifyBlock,
  readSpotifyBlock,
  type LinkWithAvailability,
} from '../src/editorial/availability.ts';
import { BANK_KEY, createBankService, type BankData } from '../src/editorial/bank.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';
import type { PlaybackQuery, PlaybackResolver, Resolution } from '../src/links/playback.ts';
import { BEFORE_LAUNCH, editorial, NOTES, work } from '../test/support/editorial.ts';
import {
  available,
  expectNoSpotify,
  failure,
  notPlayable,
  putLink,
} from '../test/editorial/support/playback.ts';
import { useTables } from './support/fixtures.ts';

const newTable = useTables();

async function world(count: number) {
  const { client, tableName } = await newTable();
  const catalog = new DynamoCatalogRepository(client, tableName);
  for (let n = 1; n <= count; n += 1) await catalog.commit({ works: [work(n)] });
  const store = new DynamoEditorialStore(client, tableName);
  const clock = { now: BEFORE_LAUNCH };
  const bank = createBankService({ store, catalog, now: () => clock.now });
  return { ...editorial(store, catalog as CatalogRepository, clock), store, catalog, clock, bank };
}

// Resolvedor simulado: ninguna prueba llama a Spotify.
const resolverOf = (result: Resolution, calls: PlaybackQuery[] = []): PlaybackResolver => ({
  async resolve(query, scope) {
    scope?.beforeRequest?.();
    calls.push(query);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return result;
  },
});

/** Aprobada con su enlace propio, sin datos de Spotify. */
async function approvedOwn(w: Awaited<ReturnType<typeof world>>, n: number) {
  const id = await w.approved(n, { link: false });
  await putLink(w.store, `rec_${n}`);
  return id;
}

describe('banco y disponibilidad sobre DynamoDB Local', () => {
  it('fija, repone y retira el banco con versiones y eventos', async () => {
    const w = await world(4);
    const ids = [await w.approved(1), await w.approved(2), await w.approved(3)];
    await w.service.propose({ workId: 'wrk_4', notes: NOTES });
    await w.bank.setBank([ids[1]!], { requestId: 'fijar-banco' });
    const { data } = await w.bank.refresh({ requestId: 'tick-1-bank', actor: 'system' });
    expect(data.added.map((a) => a.entryId)).toEqual([ids[0], ids[2]]);
    expect(data.missing).toBe(4);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    const second = await w.bank.refresh({ requestId: 'tick-2-bank', actor: 'system' });
    expect(second.data.removed).toEqual([{ entryId: ids[0], reason: 'veto' }]);
    const stored = (await w.store.get(BANK_KEY.pk, BANK_KEY.date))!;
    expect((stored.data as BankData).entryIds).toEqual([ids[1], ids[2]]);
    expect(stored.version).toBe(3);
    // Repetir el pedido del tick no vuelve a escribir.
    expect((await w.bank.refresh({ requestId: 'tick-2-bank', actor: 'system' })).replayed).toBe(
      true,
    );
    expect((await w.store.get(BANK_KEY.pk, BANK_KEY.date))!.version).toBe(3);
  });

  it('dos reposiciones a la vez dejan un banco coherente', async () => {
    const w = await world(9);
    for (let n = 1; n <= 9; n += 1) await w.approved(n);
    await Promise.all([
      w.bank.refresh({ requestId: 'a', actor: 'system' }),
      w.bank.refresh({ requestId: 'b', actor: 'system' }),
    ]);
    const { entryIds } = (await w.store.get(BANK_KEY.pk, BANK_KEY.date))!.data as BankData;
    expect(entryIds).toHaveLength(7);
    expect(new Set(entryIds).size).toBe(7);
  });

  it('confirma la indisponibilidad y retira TRACK en una sola transacción', async () => {
    const w = await world(1);
    const entryId = await approvedOwn(w, 1);
    const date = '2027-01-04';
    await w.service.assign(date, entryId);
    w.clock.now = new Date('2026-12-31T10:30:00Z');
    const service = createAvailabilityService({
      store: w.store,
      catalog: w.catalog,
      resolver: resolverOf(notPlayable),
      now: () => w.clock.now,
    });
    await service.run();
    expect(await w.store.get('TRACK', date)).not.toBeNull();
    w.clock.now = new Date('2026-12-31T11:40:00Z');
    await service.run();
    expect((await w.store.get('LINK', 'spotify#rec_1'))?.data).toMatchObject({
      availability: { status: 'unavailable' },
    });
    expect(await w.store.get('TRACK', date)).toBeNull();
    expect((await w.store.get('DAY', date))?.data).toMatchObject({ entryId });
    expectNoSpotify((await w.store.get('LINK', 'spotify#rec_1'))?.data);
  });

  it('reclama cada comprobación una sola vez y comparte el bloqueo por 429', async () => {
    const w = await world(2);
    const a = await approvedOwn(w, 1);
    const b = await approvedOwn(w, 2);
    await w.service.assign('2027-01-04', a);
    await w.service.assign('2027-01-05', b);
    w.clock.now = new Date('2026-12-31T10:30:00Z');
    const calls: PlaybackQuery[] = [];
    const service = () =>
      createAvailabilityService({
        store: w.store,
        catalog: w.catalog,
        resolver: resolverOf(available(1), calls),
        now: () => w.clock.now,
      });
    await Promise.all([service().run(), service().run(), service().run()]);
    expect(calls.map((q) => q.title)).toEqual(['Tema 1']);
    const link = (await w.store.get('LINK', 'spotify#rec_1'))!.data as LinkWithAvailability;
    expect(availabilityOf(link)).toBe('ok');

    w.clock.now = new Date('2027-01-02T10:30:00Z');
    const limited = createAvailabilityService({
      store: w.store,
      catalog: w.catalog,
      resolver: resolverOf(failure('rate-limited', 7_200_000)),
      now: () => w.clock.now,
    });
    const run = await limited.run();
    expect(run.requests).toBe(1);
    const block = await readSpotifyBlock(w.store);
    expect(block?.toISOString()).toBe('2027-01-02T12:30:00.000Z');
    await extendSpotifyBlock(w.store, new Date('2027-01-02T11:00:00Z'));
    expect(await readSpotifyBlock(w.store)).toEqual(block);
    expect((await service().run()).requests).toBe(0);
  });
});

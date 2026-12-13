import { describe, expect, it } from 'vitest';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import type { CatalogRepository } from '../src/catalog/repository.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';
import { createExtraReader } from '../src/editorial/extra-reader.ts';
import type { Command } from '../src/editorial/service.ts';
import { editorial, NOTES, spotify, work, type WorkSpec } from '../test/support/editorial.ts';
import { useTables } from './support/fixtures.ts';

const newTable = useTables();
const DATE = '2027-03-10';
const ORDER: Command = { reason: 'decisión editorial de Mati', principal: 'arn:aws:sts::1:mati' };
const ONE_WINS = ['fulfilled', 'rejected'];

/** Tabla real (Local) con el modelo editorial activo y las obras sintéticas. */
async function world(specs: WorkSpec[]) {
  const { client, tableName } = await newTable();
  const catalog = new DynamoCatalogRepository(client, tableName);
  for (const [index, spec] of [...specs, {}].entries()) {
    await catalog.commit({ works: [work(index + 1, spec)] });
  }
  const store = new DynamoEditorialStore(client, tableName);
  const w = editorial(store, catalog as CatalogRepository);
  await w.service.assign('2027-12-30', await w.approved(specs.length + 1));
  const extra = (
    n: number,
    input: Partial<Parameters<typeof w.service.requestExtra>[0]> = {},
    command: Command = ORDER,
  ) =>
    w.service.requestExtra(
      { date: DATE, publishAt: '2027-03-10T15:00:00Z', workId: `wrk_${n}`, notes: NOTES, ...input },
      command,
    );
  return { ...w, store, extra, reader: createExtraReader(store) };
}

const outcomes = async (promises: Promise<unknown>[]) =>
  (await Promise.allSettled(promises)).map((r) => r.status).sort();

describe('extraordinarias sobre DynamoDB Local', () => {
  it('crea, lee y repite de forma idempotente sin tocar la ordinaria', async () => {
    const w = await world([{}, {}]);
    const ordinary = await w.approved(2);
    await w.service.assign(DATE, ordinary);
    await w.service.link('rec_1', spotify(1));
    const tracks = await w.store.list('TRACK');
    const order = { ...ORDER, requestId: 'extra-local-1' };
    const first = await w.extra(1, {}, order);
    const again = await w.extra(1, {}, order);
    expect(again.replayed).toBe(true);
    expect(await w.reader.listExtras()).toEqual([first.data]);
    expect(await w.reader.getExtra(DATE, first.data.id)).toEqual(first.data);
    expect(await w.store.list('TRACK')).toEqual(tracks);
    expect((await w.store.get('DAY', DATE))?.data).toMatchObject({ entryId: ordinary });
  });

  it('extra y ordinaria con la misma obra a la vez: gana una y queda un reclamo', async () => {
    const w = await world([{}]);
    const id = await w.approved(1);
    expect(await outcomes([w.extra(1), w.service.assign('2027-06-01', id)])).toEqual(ONE_WINS);
    expect((await w.store.list('CLAIM')).filter((c) => c.date.endsWith('wrk_1'))).toHaveLength(1);
  });

  it('dos extras con la misma obra a la vez: gana una', async () => {
    const w = await world([{}]);
    await w.service.link('rec_1', spotify(1));
    expect(
      await outcomes([
        w.extra(1),
        w.extra(1, { date: '2027-04-01', publishAt: '2027-04-01T00:00:00Z' }),
      ]),
    ).toEqual(ONE_WINS);
    expect(await w.reader.listExtras()).toHaveLength(1);
  });

  it('extra y ordinaria del mismo artista dentro de la ventana a la vez: gana una', async () => {
    const w = await world([{ artistId: 'art_x' }, { artistId: 'art_x' }]);
    const id = await w.approved(2);
    await w.service.link('rec_1', spotify(1));
    expect(await outcomes([w.extra(1), w.service.assign('2027-03-15', id)])).toEqual(ONE_WINS);
  });

  it('dos extras distintas en la misma fecha a la vez conviven', async () => {
    const w = await world([{}, {}]);
    await w.service.link('rec_1', spotify(1));
    await w.service.link('rec_2', spotify(2));
    const results = await Promise.allSettled([w.extra(1), w.extra(2)]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await w.reader.listExtras({ from: DATE, to: DATE })).toHaveLength(2);
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import { CatalogConflictError } from '../src/catalog/repository.ts';
import { createResolver } from '../src/catalog/resolve.ts';
import { createCatalogService } from '../src/catalog/service.ts';
import type { Work } from '../src/catalog/types.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';
import { createEditorialService } from '../src/editorial/service.ts';
import { clock, fakeSources, REC_1, sequentialIds, SONG } from '../test/support/catalog-fakes.ts';
import { createDocClient, createTestTable, deleteTestTable, snapshotTable } from './support/aws.ts';

const client = createDocClient();
let table: string;

beforeAll(async () => {
  table = await createTestTable(client);
});
afterAll(() => deleteTestTable(client, table));

describe('catálogo sobre DynamoDB Local', () => {
  it('guarda WORK, CATART y XREF, es idempotente y detecta escrituras concurrentes', async () => {
    const repository = new DynamoCatalogRepository(client, table);
    const service = createCatalogService(repository, { newId: sequentialIds(), now: clock });
    const resolve = createResolver(fakeSources([SONG]), clock);
    const { draft } = await resolve({ title: 'Faro Azul', artist: 'Los Inventados' });

    const first = await service.save(draft);
    const before = await snapshotTable(client, table);
    const second = await service.save(draft);
    expect(second.outcome).toBe('unchanged');
    expect(await snapshotTable(client, table)).toEqual(before);
    expect(new Set(before.map((item) => item.pk))).toEqual(new Set(['WORK', 'CATART', 'XREF']));
    expect(await repository.getXref(`mbr#${REC_1}`)).toBe(first.work.id);
    expect(await repository.listWorks()).toEqual([first.work]);

    // Versión vieja y XREF ocupada: nada se escribe.
    await expect(repository.commit({ works: [first.work] })).rejects.toThrow(CatalogConflictError);
    await expect(
      repository.commit({
        works: [{ ...first.work, version: 2 }],
        xrefs: [{ key: `mbr#${REC_1}`, target: 'wrk_otra' }],
      }),
    ).rejects.toThrow(CatalogConflictError);
    expect(await snapshotTable(client, table)).toEqual(before);

    const corrected = await service.correct(first.work.id, {
      field: 'year',
      value: '1990',
      source: 'prueba',
      reason: 'prueba',
    });
    expect((await repository.getWork(corrected.id))?.version).toBe(2);
  });
});

describe('escrituras administrativas del catálogo sobre DynamoDB Local', () => {
  const principal = 'arn:aws:iam::650387442642:user/editor';
  const order = (requestId: string, extra: Record<string, unknown> = {}) => ({
    requestId,
    principal,
    reason: 'prueba de catálogo',
    ...extra,
  });

  it('alta, corrección y enriquecimiento con historial, idempotencia y versión', async () => {
    const catalog = new DynamoCatalogRepository(client, table);
    const store = new DynamoEditorialStore(client, table);
    const service = createEditorialService({ store, catalog, now: clock });
    let fault = { artist: true };
    const resolve = (input: Parameters<ReturnType<typeof createResolver>>[0]) =>
      createResolver(
        fakeSources(
          [
            {
              ...SONG,
              title: 'Faro Rojo',
              artistName: 'Otra Banda Inventada',
              artistMbid: '33333333-3333-3333-3333-333333333333',
              workMbid: 'cccccccc-0000-0000-0000-000000000001',
              isrcs: [],
              recordings: [
                {
                  ...SONG.recordings[0]!,
                  mbid: 'dddddddd-0000-0000-0000-000000000001',
                  title: 'Faro Rojo',
                },
              ],
            },
          ],
          fault,
        ),
        clock,
      )(input);
    const input = { title: 'Faro Rojo', artist: 'Otra Banda Inventada' };

    const created = await service.createWork(input, order('req-int-work-1'), resolve);
    const work = created.data.work as Work;
    expect(work).toMatchObject({ identity: 'provisional', version: 1 });
    const replay = await service.createWork(input, order('req-int-work-1'), resolve);
    expect(replay).toMatchObject({ replayed: true, data: { work: { id: work.id } } });
    await expect(service.createWork(input, order('req-int-work-2'), resolve)).rejects.toMatchObject(
      {
        code: 'ALREADY_EXISTS',
      },
    );

    fault = { artist: false };
    // Otra escritura de la obra entre la consulta y la transacción: no se pisa.
    await expect(
      service.enrichWork(work.id, 1, order('req-int-work-3'), async (song) => {
        const result = await resolve(song);
        await service.correctWork(
          work.id,
          1,
          { field: 'genre', value: 'review', source: 'prueba' },
          order('req-int-work-4'),
        );
        return result;
      }),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect((await catalog.getWork(work.id))?.version).toBe(2);

    const enriched = await service.enrichWork(work.id, 2, order('req-int-work-5'), resolve);
    expect(enriched.data).toMatchObject({
      outcome: 'updated',
      work: { identity: 'linked', version: 3 },
    });
    expect((await catalog.getWork(work.id))?.genre).toMatchObject({
      value: 'review',
      source: 'editorial',
    });

    const events = (await store.list(`EVENT#${clock().toISOString().slice(0, 4)}`)).map(
      (item) => item.data as { action: string; principal?: string; workId?: string },
    );
    // El reloj de prueba es fijo: el orden dentro del mismo instante no está definido.
    expect(
      events
        .filter((e) => e.workId === work.id)
        .map((e) => e.action)
        .sort(),
    ).toEqual(['work-corrected', 'work-created', 'work-enriched']);
    expect(events.every((e) => e.principal === principal)).toBe(true);
  });
});

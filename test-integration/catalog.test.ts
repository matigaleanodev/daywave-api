import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import { CatalogConflictError } from '../src/catalog/repository.ts';
import { createResolver } from '../src/catalog/resolve.ts';
import { createCatalogService } from '../src/catalog/service.ts';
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

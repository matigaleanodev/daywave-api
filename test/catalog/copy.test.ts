import { describe, expect, it } from 'vitest';
import { InMemoryCatalogRepository } from '../../src/catalog/in-memory-repository.ts';
import { CatalogConflictError } from '../../src/catalog/repository.ts';
import { artist, work } from '../support/editorial.ts';

describe('copia entre catálogos', () => {
  it('guarda tal cual entidades con versión mayor que 1 cuando faltan', async () => {
    const target = new InMemoryCatalogRepository();
    const copied = { ...work(1), version: 4 };
    await target.commit({
      copy: true,
      works: [copied],
      artists: [{ ...artist('art_1'), version: 3 }],
      xrefs: [{ key: 'isrc#X', target: 'wrk_1' }],
    });
    expect(await target.getWork('wrk_1')).toEqual(copied);
    expect((await target.getArtist('art_1'))?.version).toBe(3);
    expect(await target.getXref('isrc#X')).toBe('wrk_1');
  });

  it('no pisa una entidad que ya existe', async () => {
    const target = new InMemoryCatalogRepository({ works: [work(1)], artists: [], xrefs: {} });
    await expect(
      target.commit({ copy: true, works: [{ ...work(1), version: 2 }] }),
    ).rejects.toBeInstanceOf(CatalogConflictError);
    expect((await target.getWork('wrk_1'))?.version).toBe(1);
  });
});

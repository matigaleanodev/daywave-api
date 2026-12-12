import { describe, expect, it } from 'vitest';
import { InMemoryCatalogRepository } from '../../src/catalog/in-memory-repository.ts';
import { CatalogConflictError } from '../../src/catalog/repository.ts';
import { OverlayCatalog, OverlayEditorialStore } from '../../src/editorial/overlay.ts';
import { EditorialConflictError, InMemoryEditorialStore } from '../../src/editorial/store.ts';
import { work } from '../support/editorial.ts';

describe('capa de ensayo sobre el destino', () => {
  it('lee el destino, guarda en memoria y no escribe en el destino', async () => {
    const base = new InMemoryEditorialStore([{ pk: 'DAY', date: '2027-01-02', version: 1 }]);
    const overlay = new OverlayEditorialStore(base);
    await overlay.transact([
      { type: 'put', item: { pk: 'DAY', date: '2027-01-01', version: 1 }, expect: 'absent' },
      { type: 'delete', key: { pk: 'DAY', date: '2027-01-02' } },
    ]);
    expect((await overlay.list('DAY')).map((i) => i.date)).toEqual(['2027-01-01']);
    expect(await overlay.get('DAY', '2027-01-02')).toBeNull();
    expect((await base.list('DAY')).map((i) => i.date)).toEqual(['2027-01-02']);
    expect(overlay.writes).toBe(2);
  });

  it('respeta las condiciones contra lo que ya hay en el destino', async () => {
    const base = new InMemoryEditorialStore([{ pk: 'DAY', date: '2027-01-02', version: 3 }]);
    const overlay = new OverlayEditorialStore(base);
    await expect(
      overlay.transact([
        { type: 'check', key: { pk: 'DAY', date: '2027-01-02' }, expect: 2 },
        { type: 'put', item: { pk: 'DAY', date: '2027-01-03', version: 1 } },
      ]),
    ).rejects.toBeInstanceOf(EditorialConflictError);
    expect(await overlay.get('DAY', '2027-01-03')).toBeNull();
  });

  it('ve las obras copiadas al catálogo de ensayo como ítems de la tabla', async () => {
    const catalog = new OverlayCatalog(new InMemoryCatalogRepository());
    const overlay = new OverlayEditorialStore(new InMemoryEditorialStore(), catalog);
    await catalog.commit({ copy: true, works: [{ ...work(1), version: 2 }] });
    expect(await overlay.get('WORK', 'wrk_1')).toMatchObject({ version: 2 });
    await expect(catalog.commit({ copy: true, works: [work(1)] })).rejects.toBeInstanceOf(
      CatalogConflictError,
    );
    expect((await catalog.listWorks()).map((w) => w.id)).toEqual(['wrk_1']);
  });
});

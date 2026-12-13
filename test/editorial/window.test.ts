import { describe, expect, it } from 'vitest';
import { createCatalogService } from '../../src/catalog/service.ts';
import type { EditorialStore } from '../../src/editorial/store.ts';
import { work, world } from '../support/editorial.ts';

const code = (expected: string) => expect.objectContaining({ code: expected }) as unknown as Error;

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

async function setup(n: number) {
  const w = world(Array.from({ length: n }, (_, i) => work(i + 1)));
  const ids: string[] = [];
  for (let i = 1; i <= n; i += 1) ids.push(await w.approved(i));
  return { ...w, ids };
}

describe('revalidación de la ventana', () => {
  it('clasifica cada fecha sin escribir nada', async () => {
    const w = await setup(4);
    await w.service.assign('2027-02-01', w.ids[0]!);
    await w.service.assign('2027-02-02', w.ids[1]!);
    await w.service.assign('2027-02-04', w.ids[2]!);
    await w.service.setVeto('work', 'wrk_2', true, { reason: 'prueba' });
    await w.service.revise(w.ids[2]!, {
      notes: { es: 'Otra nota inventada y suficientemente larga.' },
    });
    const before = w.store.snapshot();
    const { dates } = await w.service.assessWindow({
      from: '2027-02-01',
      to: '2027-02-04',
      protectedThrough: '2027-02-02',
    });
    expect(w.store.snapshot()).toEqual(before);
    expect(dates.map((d) => [d.date, d.status, d.protected])).toEqual([
      ['2027-02-01', 'ok', true],
      ['2027-02-02', 'compromised', true],
      ['2027-02-03', 'gap', false],
      ['2027-02-04', 'incomplete', false],
    ]);
    expect(dates[1]!.blocking).toContain('veto');
    expect(dates[3]!.pending).toContain('notas-sin-aprobar');
  });

  it('una corrección de datos deja la fecha en revisión, no comprometida', async () => {
    const w = await setup(2);
    await w.service.assign('2027-02-01', w.ids[0]!);
    await createCatalogService(w.catalog).correct('wrk_1', {
      field: 'year',
      value: '1991',
      source: 'contraportada',
      reason: 'error',
    });
    const [date] = (await w.service.assessWindow({ from: '2027-02-01', to: '2027-02-01' })).dates;
    expect(date!.status).toBe('review');
    expect(date!.review).toContain('seleccion-sin-aprobar');
  });

  it('una excepción registrada por Mati se revalida como excepción autorizada', async () => {
    const w = world([work(1), work(2, { artistId: 'art_1' })]);
    const a = await w.approved(1);
    const b = await w.approved(2);
    await w.service.assign('2027-02-01', a);
    await expect(w.service.assign('2027-02-05', b)).rejects.toEqual(code('RULE_VIOLATION'));
    await w.service.assign('2027-02-05', b, {
      exception: { kind: 'E-3', reason: 'decisión editorial' },
    });
    const { dates } = await w.service.assessWindow({ from: '2027-02-05', to: '2027-02-05' });
    expect(dates[0]!.status).toBe('ok');
    expect(dates[0]!.blocking).toEqual([]);
  });

  it('rechaza rangos inválidos o demasiado largos', async () => {
    const w = await setup(1);
    await expect(w.service.assessWindow({ from: '2027-02-02', to: '2027-02-01' })).rejects.toEqual(
      code('INVALID'),
    );
    await expect(w.service.assessWindow({ from: '2027-01-01', to: '2027-06-01' })).rejects.toEqual(
      code('INVALID'),
    );
  });

  it('no convierte avisos en bloqueos', async () => {
    const w = await setup(2);
    await w.service.assign('2027-02-01', w.ids[0]!);
    const [date] = (await w.service.assessWindow({ from: '2027-02-01', to: '2027-02-01' })).dates;
    expect(date!.blocking).toEqual([]);
    expect(date!.status).toBe('ok');
  });
});

describe('asignación condicionada (servicios para cierre y contingencia)', () => {
  it('con el ocupante esperado distinto falla con conflicto y no escribe', async () => {
    const w = await setup(3);
    await w.service.assign('2027-02-01', w.ids[0]!);
    await expect(
      w.service.assign('2027-02-01', w.ids[1]!, { replace: true, expectedEntryId: w.ids[2]! }),
    ).rejects.toEqual(code('VERSION_CONFLICT'));
    await expect(
      w.service.assign('2027-02-01', w.ids[1]!, { replace: true, expectedEntryId: null }),
    ).rejects.toEqual(code('VERSION_CONFLICT'));
    await w.service.assign('2027-02-01', w.ids[1]!, { replace: true, expectedEntryId: w.ids[0]! });
  });

  it('desde el banco: la entrada sale del banco en la misma orden', async () => {
    const w = await setup(3);
    await setBank(w.store, [w.ids[0]!, w.ids[1]!]);
    await expect(w.service.assign('2027-02-01', w.ids[2]!, { fromBank: true })).rejects.toEqual(
      code('VERSION_CONFLICT'),
    );
    await w.service.assign('2027-02-01', w.ids[1]!, { fromBank: true });
    expect((await w.store.get('BANK', 'current'))?.data).toEqual({ entryIds: [w.ids[0]] });
  });

  it('P-08 y P-13: Mati cambia una fecha protegida sin tocar las demás', async () => {
    const w = await setup(3);
    await w.service.assign('2027-02-01', w.ids[0]!);
    await w.service.assign('2027-02-02', w.ids[1]!);
    w.clock.now = new Date('2027-01-30T23:30:00Z');
    await w.service.assign('2027-02-01', w.ids[2]!, { replace: true });
    const days = (await w.store.list('DAY')).map((d) => [
      d.date,
      (d.data as { entryId?: string }).entryId,
    ]);
    expect(days).toEqual([
      ['2027-02-01', w.ids[2]],
      ['2027-02-02', w.ids[1]],
    ]);
  });

  it('P-14: una fecha visible en UTC+14 no admite cambio de canción', async () => {
    const w = await setup(2);
    await w.service.assign('2027-02-01', w.ids[0]!);
    w.clock.now = new Date('2027-01-31T10:00:00Z');
    await expect(w.service.assign('2027-02-01', w.ids[1]!, { replace: true })).rejects.toEqual(
      code('ALREADY_VISIBLE'),
    );
  });
});

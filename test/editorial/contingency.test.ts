import { describe, expect, it } from 'vitest';
import { createAlertService } from '../../src/editorial/alerts.ts';
import { createContingency, firstOpenDate } from '../../src/editorial/contingency.ts';
import type { EditorialStore } from '../../src/editorial/store.ts';
import type { Entry } from '../../src/editorial/types.ts';
import { work, world } from '../support/editorial.ts';

// Sábado 6/2/2027 20:30 en Buenos Aires: el cierre de las 20:00 protege del 8 al 14 de febrero.
const AFTER_CLOSE = new Date('2027-02-06T23:30:00Z');
const FIRM = '2027-02-10';
const FLEXIBLE = '2027-02-17';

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

async function setAvailability(store: EditorialStore, recordingId: string, status: string) {
  const link = (await store.get('LINK', `spotify#${recordingId}`))!;
  await store.transact([
    {
      type: 'put',
      item: {
        ...link,
        version: (link.version ?? 0) + 1,
        data: {
          ...(link.data as object),
          availability: { trackId: (link.data as { trackId: string }).trackId, status },
        },
      },
      expect: link.version ?? 'absent',
    },
  ]);
}

const entry = async (store: EditorialStore, id: string) =>
  (await store.get('ENTRY', id))!.data as Entry;
const dayOf = async (store: EditorialStore, date: string) =>
  (await store.get('DAY', date))?.data as { entryId?: string; pinned: boolean } | undefined;

/** Mundo con `n` obras aprobadas y enlazadas, y la contingencia ya creada. */
async function setup(n: number) {
  const w = world(Array.from({ length: n }, (_, i) => work(i + 1)));
  const ids: string[] = [];
  for (let i = 1; i <= n; i += 1) ids.push(await w.approved(i));
  const contingency = createContingency({
    store: w.store,
    service: w.service,
    catalog: w.catalog,
    now: () => w.clock.now,
  });
  return { ...w, ids, contingency };
}

describe('contingencia editorial', () => {
  it('sin el modelo editorial activo no hace nada ni lo activa', async () => {
    const w = await setup(2);
    w.clock.now = AFTER_CLOSE;
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'skipped' });
    expect(await w.contingency.resolveFirm()).toEqual([]);
    expect(await w.store.get('CONFIG', 'editorial-model')).toBeNull();
  });

  it('paso 1: la edición programada válida se queda', async () => {
    const w = await setup(2);
    await w.service.assign(FIRM, w.ids[0]!);
    w.clock.now = AFTER_CLOSE;
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'kept', step: 1 });
  });

  it('B-1: programada vetada en semana protegida → banco revalidado, sale del banco', async () => {
    const w = await setup(3);
    await w.service.assign(FIRM, w.ids[0]!);
    await setBank(w.store, [w.ids[1]!, w.ids[2]!]);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    w.clock.now = AFTER_CLOSE;
    const outcome = await w.contingency.resolve(FIRM);
    expect(outcome).toMatchObject({
      action: 'replaced',
      step: 2,
      from: w.ids[0],
      to: w.ids[1],
      causes: expect.arrayContaining(['veto']) as unknown as string[],
    });
    expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[1]);
    expect((await w.store.get('BANK', 'current'))?.data).toEqual({ entryIds: [w.ids[2]] });
    expect((await entry(w.store, w.ids[0]!)).date).toBeUndefined();
    // Idempotente: repetir no vuelve a reemplazar.
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'kept', step: 1 });
    const events = await w.service.history({ date: FIRM });
    expect(JSON.stringify(events)).toContain('contingencia: paso 2');
  });

  it('B-4: una reserva del mismo artista a 5 días se descarta y sigue el orden', async () => {
    const w = world([
      work(1),
      work(2, { artistId: 'art_9' }),
      work(3, { artistId: 'art_9' }),
      work(4),
    ]);
    const ids = [
      await w.approved(1),
      await w.approved(2),
      await w.approved(3),
      await w.approved(4),
    ];
    const contingency = createContingency({ ...w, now: () => w.clock.now });
    await w.service.assign(FIRM, ids[0]!);
    await w.service.assign('2027-02-15', ids[1]!);
    await setBank(w.store, [ids[2]!, ids[3]!]);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    w.clock.now = AFTER_CLOSE;
    expect(await contingency.resolve(FIRM)).toMatchObject({
      action: 'replaced',
      step: 2,
      to: ids[3],
    });
    expect((await w.store.get('BANK', 'current'))?.data).toEqual({ entryIds: [ids[2]] });
  });

  it('B-2: sin reservas elegibles usa una aprobada del catálogo, determinista', async () => {
    const w = await setup(4);
    await w.service.assign(FIRM, w.ids[0]!);
    // La obra 2 ya está programada cerca: el catálogo prefiere artistas sin fechas.
    await w.service.assign('2027-02-20', w.ids[1]!);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    w.clock.now = AFTER_CLOSE;
    const outcome = await w.contingency.resolve(FIRM);
    expect(outcome).toMatchObject({ action: 'replaced', step: 3, to: w.ids[2] });
  });

  it('B-3: sin alternativa no publica, no retira la edición y no aprueba pendientes', async () => {
    const w = await setup(1);
    await w.service.assign(FIRM, w.ids[0]!);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    w.clock.now = AFTER_CLOSE;
    const outcome = await w.contingency.resolve(FIRM);
    expect(outcome).toMatchObject({ action: 'none', step: 4, reason: 'sin-alternativa' });
    expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[0]);
    expect(await w.store.list('TRACK')).toEqual([]);
  });

  it('un hueco en la semana protegida se completa desde el banco', async () => {
    const w = await setup(3);
    await w.service.assign('2027-02-09', w.ids[0]!);
    await setBank(w.store, [w.ids[1]!]);
    w.clock.now = AFTER_CLOSE;
    expect(await w.contingency.resolve(FIRM)).toMatchObject({
      action: 'replaced',
      step: 2,
      to: w.ids[1],
    });
    expect((await entry(w.store, w.ids[1]!)).date).toBe(FIRM);
  });

  it('B-6: una fijada comprometida no se reemplaza', async () => {
    const w = await setup(2);
    await w.service.assign(FIRM, w.ids[0]!);
    await w.service.setPinned(FIRM, true);
    await setBank(w.store, [w.ids[1]!]);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    w.clock.now = AFTER_CLOSE;
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'none', reason: 'fijada' });
    expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[0]);
  });

  it('fuera de la semana protegida solo informa; al cerrar se resuelve', async () => {
    const w = await setup(2);
    await w.service.assign(FLEXIBLE, w.ids[0]!);
    await setBank(w.store, [w.ids[1]!]);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    w.clock.now = AFTER_CLOSE;
    expect(await w.contingency.resolve(FLEXIBLE)).toMatchObject({
      action: 'none',
      reason: 'flexible',
    });
    expect(await w.contingency.resolve(FLEXIBLE, { allowFlexible: true })).toMatchObject({
      action: 'replaced',
    });
  });

  it('una fecha visible no cambia de canción (D-8)', async () => {
    const w = await setup(2);
    await w.service.assign('2027-02-07', w.ids[0]!);
    await setBank(w.store, [w.ids[1]!]);
    w.clock.now = AFTER_CLOSE;
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    expect(await w.contingency.resolve('2027-02-07')).toMatchObject({
      action: 'none',
      reason: 'visible',
    });
  });

  it('pista no disponible confirmada reemplaza; desconocida no', async () => {
    const w = await setup(2);
    await w.service.assign(FIRM, w.ids[0]!);
    await setBank(w.store, [w.ids[1]!]);
    w.clock.now = AFTER_CLOSE;
    await setAvailability(w.store, 'rec_1', 'unknown');
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'kept' });
    await setAvailability(w.store, 'rec_1', 'unavailable');
    expect(await w.contingency.resolve(FIRM)).toMatchObject({
      action: 'replaced',
      causes: ['spotify-no-disponible'],
    });
  });

  it('el mismo problema que vuelve después de una reasignación se resuelve de nuevo', async () => {
    const w = await setup(2);
    await w.service.assign(FIRM, w.ids[0]!);
    await setBank(w.store, [w.ids[1]!]);
    w.clock.now = AFTER_CLOSE;
    await setAvailability(w.store, 'rec_1', 'unavailable');
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'replaced', to: w.ids[1] });
    // La pista vuelve, Mati la repone en la fecha y la reserva vuelve al banco.
    await setAvailability(w.store, 'rec_1', 'ok');
    await w.service.assign(FIRM, w.ids[0]!, { replace: true });
    await setBank(w.store, [w.ids[1]!]);
    expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[0]);
    // Se vuelve a caer: es un incidente nuevo, no la repetición del anterior.
    await setAvailability(w.store, 'rec_1', 'unavailable');
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'replaced', to: w.ids[1] });
    expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[1]);
  });

  it('una caída comprobada para otra pista no compromete la edición', async () => {
    const w = await setup(2);
    await w.service.assign(FIRM, w.ids[0]!);
    await setBank(w.store, [w.ids[1]!]);
    w.clock.now = AFTER_CLOSE;
    const link = (await w.store.get('LINK', 'spotify#rec_1'))!;
    await w.store.transact([
      {
        type: 'put',
        item: {
          ...link,
          version: (link.version ?? 0) + 1,
          data: {
            ...(link.data as object),
            availability: { trackId: 'otraPista000000000000', status: 'unavailable' },
          },
        },
        expect: link.version ?? 'absent',
      },
    ]);
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'kept', step: 1 });
    expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[0]);
  });

  it('una reserva con la pista no disponible no se usa', async () => {
    const w = await setup(3);
    await w.service.assign(FIRM, w.ids[0]!);
    await setBank(w.store, [w.ids[1]!, w.ids[2]!]);
    await setAvailability(w.store, 'rec_2', 'unavailable');
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    w.clock.now = AFTER_CLOSE;
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ step: 2, to: w.ids[2] });
  });

  it('una aprobación vencida o notas pendientes no se reemplazan: decide Mati', async () => {
    const w = await setup(2);
    await w.service.assign(FIRM, w.ids[0]!);
    await setBank(w.store, [w.ids[1]!]);
    await w.service.revise(w.ids[0]!, {
      notes: { es: 'Otra nota de prueba suficientemente larga.' },
    });
    w.clock.now = AFTER_CLOSE;
    const outcome = await w.contingency.resolve(FIRM);
    expect(outcome).toMatchObject({ action: 'kept', step: 1 });
    expect(outcome.reason).toMatch(/^requiere-/);
    expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[0]);
  });

  it('dos contingencias simultáneas: una reemplaza, la otra no duplica', async () => {
    const w = await setup(3);
    await w.service.assign(FIRM, w.ids[0]!);
    await setBank(w.store, [w.ids[1]!, w.ids[2]!]);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    w.clock.now = AFTER_CLOSE;
    const other = createContingency({ ...w, now: () => w.clock.now });
    const results = await Promise.all([w.contingency.resolve(FIRM), other.resolve(FIRM)]);
    const replaced = results.filter((r) => r.action === 'replaced');
    expect(replaced.length).toBeGreaterThanOrEqual(1);
    const scheduled = (await w.store.list('DAY')).filter(
      (d) => (d.data as { entryId?: string }).entryId,
    );
    expect(scheduled.map((d) => d.date)).toEqual([FIRM]);
    const remaining = ((await w.store.get('BANK', 'current'))?.data as { entryIds: string[] })
      .entryIds;
    const used = (await dayOf(w.store, FIRM))!.entryId!;
    expect(remaining).not.toContain(used);
    expect((await entry(w.store, remaining[0] ?? used)).date ?? FIRM).toBe(FIRM);
  });

  it('reevalúa si el operador asignó una reserva inmediatamente antes de la escritura', async () => {
    const w = await setup(3);
    const [original, first, second] = w.ids as [string, string, string];
    await w.service.assign(FIRM, original);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    await setBank(w.store, [first, second]);
    w.clock.now = AFTER_CLOSE;
    const service = {
      ...w.service,
      assign: async (...args: Parameters<typeof w.service.assign>) => {
        if (args[1] === first && !args[3]?.dryRun) await w.service.assign('2027-02-15', first);
        return w.service.assign(...args);
      },
    };
    const contingency = createContingency({ ...w, service, now: () => w.clock.now });
    expect(await contingency.resolve(FIRM)).toMatchObject({ action: 'replaced', to: second });
    expect((await dayOf(w.store, '2027-02-15'))?.entryId).toBe(first);
  });

  it('impide la sustitución si cruza el umbral antes de la transacción, incluso sin TRACK', async () => {
    const w = await setup(2);
    await w.service.assign(FIRM, w.ids[0]!);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    expect(await w.store.get('TRACK', FIRM)).toBeNull();
    await setBank(w.store, [w.ids[1]!]);
    w.clock.now = new Date('2027-02-09T09:59:59Z');
    const get = w.store.get.bind(w.store);
    w.store.get = async (pk, key) => {
      const item = await get(pk, key);
      if (pk.startsWith('EVENT#') && key.startsWith('2027-02-09T09:59:59.'))
        w.clock.now = new Date('2027-02-09T10:00:00Z');
      return item;
    };
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'none' });
    expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[0]);
    expect(await w.store.get('TRACK', FIRM)).toBeNull();
  });

  it('guarda ambos avisos con la sustitución y los recupera tras un nuevo tick', async () => {
    const w = await setup(2);
    await w.service.assign(FIRM, w.ids[0]!);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    await setBank(w.store, [w.ids[1]!]);
    w.clock.now = AFTER_CLOSE;
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'replaced' });
    // Simula una caída antes del paso de avisos: la próxima evaluación ya da válida.
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'kept' });
    const alerts = createAlertService({ store: w.store });
    const messages: string[] = [];
    const notifier = {
      publish: async ({ body }: { body: string }) => {
        messages.push(body);
      },
    };
    expect(await alerts.flush(notifier)).toEqual({ status: 'sent', alerts: 2 });
    expect(messages[0]).toContain('x-post-changed');
    expect(messages[0]).toContain('contingency-applied');
    expect(await alerts.flush(notifier)).toEqual({ status: 'idle', alerts: 0 });
  });

  it('retira una proyección confirmada indisponible sin alternativa antes de publicar', async () => {
    const w = await setup(1);
    await w.service.assign(FIRM, w.ids[0]!);
    w.clock.now = AFTER_CLOSE;
    await setAvailability(w.store, 'rec_1', 'unknown');
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'kept' });
    expect(await w.store.get('TRACK', FIRM)).not.toBeNull();
    await setAvailability(w.store, 'rec_1', 'unavailable');
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'none', step: 4 });
    expect(await w.store.get('TRACK', FIRM)).toBeNull();
    expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[0]);
  });

  it('restaura la misma edición si se confirma su recuperación antes de publicar', async () => {
    const w = await setup(1);
    await w.service.assign(FIRM, w.ids[0]!);
    w.clock.now = AFTER_CLOSE;
    await setAvailability(w.store, 'rec_1', 'unavailable');
    await w.contingency.resolve(FIRM);
    expect(await w.store.get('TRACK', FIRM)).toBeNull();
    await setAvailability(w.store, 'rec_1', 'ok');
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'kept' });
    expect(await w.store.get('TRACK', FIRM)).toMatchObject({ recordingId: 'rec_1' });
    expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[0]);
  });

  it('preserva la proyección histórica si se confirma indisponibilidad tras el umbral', async () => {
    const w = await setup(1);
    await w.service.assign(FIRM, w.ids[0]!);
    const track = await w.store.get('TRACK', FIRM);
    w.clock.now = new Date('2027-02-09T10:00:00Z');
    await setAvailability(w.store, 'rec_1', 'unavailable');
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'none', reason: 'visible' });
    expect(await w.store.get('TRACK', FIRM)).toEqual(track);
  });

  it('revalidar no retira el TRACK que acaba de alcanzar el umbral', async () => {
    const w = await setup(1);
    await w.service.assign(FIRM, w.ids[0]!);
    const track = await w.store.get('TRACK', FIRM);
    await setAvailability(w.store, 'rec_1', 'unavailable');
    w.clock.now = new Date('2027-02-09T09:59:59Z');
    const get = w.store.get.bind(w.store);
    w.store.get = async (pk, key) => {
      const item = await get(pk, key);
      if (pk.startsWith('EVENT#') && key.startsWith('2027-02-09T09:59:59.'))
        w.clock.now = new Date('2027-02-09T10:00:00Z');
      return item;
    };
    await w.service.revalidate({ actor: 'system' });
    expect(await w.store.get('TRACK', FIRM)).toEqual(track);
  });

  it('dry-run no escribe', async () => {
    const w = await setup(2);
    await w.service.assign(FIRM, w.ids[0]!);
    await setBank(w.store, [w.ids[1]!]);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    w.clock.now = AFTER_CLOSE;
    const before = (w.store as unknown as { snapshot(): unknown[] }).snapshot();
    expect(await w.contingency.resolve(FIRM, { dryRun: true })).toMatchObject({
      action: 'replaced',
    });
    expect((w.store as unknown as { snapshot(): unknown[] }).snapshot()).toEqual(before);
  });

  it('resolveFirm recorre solo la semana protegida no visible', async () => {
    const w = await setup(2);
    await w.service.assign(FIRM, w.ids[0]!);
    w.clock.now = AFTER_CLOSE;
    const outcomes = await w.contingency.resolveFirm({ dryRun: true });
    expect(outcomes.map((o) => o.date)).toEqual([
      '2027-02-08',
      '2027-02-09',
      '2027-02-10',
      '2027-02-11',
      '2027-02-12',
      '2027-02-13',
      '2027-02-14',
    ]);
  });

  it('la primera fecha abierta es la siguiente a la visible en UTC+14', () => {
    expect(firstOpenDate(new Date('2027-02-06T09:59:00Z'), '2027-01-01')).toBe('2027-02-07');
    expect(firstOpenDate(new Date('2027-02-06T10:00:00Z'), '2027-01-01')).toBe('2027-02-08');
    expect(firstOpenDate(new Date('2026-12-13T00:00:00Z'), '2027-01-01')).toBe('2027-01-01');
  });
});

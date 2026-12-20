import { describe, expect, it } from 'vitest';
import { createAlertService } from '../../src/editorial/alerts.ts';
import { createContingency, firstOpenDate } from '../../src/editorial/contingency.ts';
import type { EditorialStore } from '../../src/editorial/store.ts';
import type { EditorialEvent, Entry } from '../../src/editorial/types.ts';
import { work, world } from '../support/editorial.ts';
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
  type FakeResolver,
} from './support/playback.ts';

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

const entry = async (store: EditorialStore, id: string) =>
  (await store.get('ENTRY', id))!.data as Entry;
const dayOf = async (store: EditorialStore, date: string) =>
  (await store.get('DAY', date))?.data as { entryId?: string; pinned: boolean } | undefined;

/** Aprobada con su enlace propio (sin datos de Spotify). */
async function approvedOwn(w: ReturnType<typeof world>, n: number) {
  const id = await w.approved(n, { link: false });
  await putLink(w.store, `rec_${n}`);
  return id;
}

/** Mundo con `n` obras aprobadas y enlazadas, y la contingencia ya creada. */
async function setup(n: number, resolver: FakeResolver = fakeResolver()) {
  const w = world(Array.from({ length: n }, (_, i) => work(i + 1)));
  const ids: string[] = [];
  for (let i = 1; i <= n; i += 1) ids.push(await approvedOwn(w, i));
  const contingency = createContingency({
    store: w.store,
    service: w.service,
    catalog: w.catalog,
    resolver,
    now: () => w.clock.now,
  });
  return { ...w, ids, contingency, resolver };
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
      await approvedOwn(w, 1),
      await approvedOwn(w, 2),
      await approvedOwn(w, 3),
      await approvedOwn(w, 4),
    ];
    const contingency = createContingency({
      ...w,
      resolver: fakeResolver(),
      now: () => w.clock.now,
    });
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

  it('una caída guardada con otra identificación o legada no compromete la edición', async () => {
    const w = await setup(2);
    await w.service.assign(FIRM, w.ids[0]!);
    await setBank(w.store, [w.ids[1]!]);
    w.clock.now = AFTER_CLOSE;
    await setAvailability(w.store, 'rec_1', 'unavailable', {
      identification: 'accepted',
      tolerate: ['other-version'],
    });
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'kept', step: 1 });
    await putLink(w.store, 'rec_1', {
      trackId: 'L'.repeat(22),
      availability: { trackId: 'L'.repeat(22), status: 'unavailable' },
    } as never);
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'kept', step: 1 });
    expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[0]);
    expect(w.resolver.calls).toEqual([]);
  });

  it('una programada ambigua no consume respaldos ni se retira', async () => {
    const w = await setup(2);
    await w.service.assign(FIRM, w.ids[0]!);
    await setBank(w.store, [w.ids[1]!]);
    w.clock.now = AFTER_CLOSE;
    await setAvailability(w.store, 'rec_1', 'ambiguous');
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'kept', step: 1 });
    expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[0]);
    expect(await w.store.get('TRACK', FIRM)).not.toBeNull();
    expect((await w.store.get('BANK', 'current'))?.data).toEqual({ entryIds: [w.ids[1]] });
    expect(w.resolver.calls).toEqual([]);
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
    const other = createContingency({ ...w, resolver: fakeResolver(), now: () => w.clock.now });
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
    const contingency = createContingency({
      ...w,
      service,
      resolver: fakeResolver(),
      now: () => w.clock.now,
    });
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

describe('contingencia: banco de siete respaldos resuelto bajo demanda', () => {
  /** La programada (obra 1) confirmada no disponible y siete respaldos (obras 2 a 8) en orden. */
  async function unavailableWithBank(resolver: FakeResolver, extra = 0) {
    const w = await setup(8 + extra, resolver);
    await w.service.assign(FIRM, w.ids[0]!);
    const bank = w.ids.slice(1, 8);
    await setBank(w.store, bank);
    w.clock.now = AFTER_CLOSE;
    await setAvailability(w.store, 'rec_1', 'unavailable');
    const events = async () =>
      (await w.store.list('EVENT#2027'))
        .map((i) => i.data as EditorialEvent)
        .filter((e) => e.action === 'availability-checked');
    const alerts = createAlertService({ store: w.store, now: () => w.clock.now });
    return { ...w, bank, events, alerts };
  }

  it.each([1, 2, 3, 4, 5, 6, 7])(
    'sustituye por el respaldo en la posición %i cuando los anteriores no sirven',
    async (position) => {
      // Los anteriores alternan no disponible y ambiguo; el de la posición pedida está disponible.
      const byTitle: Record<string, ReturnType<typeof available>> = {};
      for (let p = 1; p < position; p += 1) {
        byTitle[`Tema ${p + 1}`] = p % 2 === 0 ? ambiguous : p % 3 === 0 ? notPlayable : notFound;
      }
      const resolver = fakeResolver({ byTitle });
      const w = await unavailableWithBank(resolver);
      const written = recordWrites(w.store);
      const outcome = await w.contingency.resolve(FIRM);
      const used = w.bank[position - 1]!;
      expect(outcome).toMatchObject({
        action: 'replaced',
        step: 2,
        position,
        from: w.ids[0],
        to: used,
        causes: ['spotify-no-disponible'],
      });
      expect(outcome.bankExhausted).toBeUndefined();
      // Se resolvió cada candidata en orden, hasta la usada, y nada más.
      expect(resolver.calls.map((q) => q.title)).toEqual(
        w.bank.slice(0, position).map((_, i) => `Tema ${i + 2}`),
      );
      expect((await dayOf(w.store, FIRM))?.entryId).toBe(used);
      // Solo se consume la usada: las descartadas siguen en el banco y en su orden.
      expect((await w.store.get('BANK', 'current'))?.data).toEqual({
        entryIds: w.bank.filter((id) => id !== used),
      });
      expect(outcome.discarded ?? []).toEqual(
        w.bank.slice(0, position - 1).map((entryId, i) => ({
          step: 2,
          position: i + 1,
          entryId,
          verdict: byTitle[`Tema ${i + 2}`]!.kind,
          reason: byTitle[`Tema ${i + 2}`] === ambiguous ? 'ambiguous' : expect.any(String),
          source: 'resolved',
        })),
      );
      const history = JSON.stringify(await w.service.history({ date: FIRM }));
      expect(history).toContain(`contingencia: paso 2, respaldo ${position}`);
      const events = await w.events();
      if (position === 1) expect(events).toEqual([]);
      else {
        expect(events).toHaveLength(1);
        expect(events[0]?.after).toMatchObject({
          discarded: outcome.discarded,
          used: { step: 2, entryId: used, position },
        });
      }
      expectNoSpotify(written);
      expectNoSpotify(outcome);
      expect(await w.alerts.get(`bank-exhausted#${FIRM}`)).toBeNull();
    },
  );

  it('agotados los siete respaldos, avisa con nivel crítico y sigue con el catálogo aprobado', async () => {
    const byTitle: Record<string, ReturnType<typeof available>> = {};
    for (let n = 2; n <= 8; n += 1) byTitle[`Tema ${n}`] = n % 2 === 0 ? notFound : ambiguous;
    const resolver = fakeResolver({ byTitle });
    const w = await unavailableWithBank(resolver, 1);
    const outcome = await w.contingency.resolve(FIRM);
    expect(outcome).toMatchObject({
      action: 'replaced',
      step: 3,
      to: w.ids[8],
      bankExhausted: true,
    });
    expect(outcome.discarded?.filter((d) => d.step === 2)).toHaveLength(7);
    expect((await w.store.get('BANK', 'current'))?.data).toEqual({ entryIds: w.bank });
    expect(await w.alerts.get(`bank-exhausted#${FIRM}`)).toMatchObject({
      level: 'critical',
      status: 'open',
      detail: { unavailable: 4, ambiguous: 3, action: 'replaced', step: 3 },
    });
    // La fecha quedó resuelta: el aviso se cierra en la próxima evaluación.
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'kept', step: 1 });
    expect(await w.alerts.get(`bank-exhausted#${FIRM}`)).toMatchObject({ status: 'resolved' });
  });

  it('sin catálogo aprobado disponible no publica (paso 4) y nunca usa una no aprobada', async () => {
    const byTitle = Object.fromEntries(
      Array.from({ length: 7 }, (_, i) => [`Tema ${i + 2}`, notFound] as const),
    );
    const w = await unavailableWithBank(fakeResolver({ byTitle }), 1);
    // La obra 9 queda propuesta sin aprobar: el paso 3 no la toma aunque esté disponible.
    await w.service.reject(w.ids[8]!, { reason: 'prueba' });
    const { data } = await w.service.propose({ workId: 'wrk_9', recordingId: 'rec_9b' });
    const outcome = await w.contingency.resolve(FIRM);
    expect(outcome).toMatchObject({
      action: 'none',
      step: 4,
      reason: 'sin-alternativa',
      bankExhausted: true,
    });
    expect(outcome.to).toBeUndefined();
    expect(w.resolver.calls.map((q) => q.title)).toEqual(w.bank.map((_, i) => `Tema ${i + 2}`));
    expect((await entry(w.store, data.id)).date).toBeUndefined();
    expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[0]);
    expect(await w.store.get('TRACK', FIRM)).toBeNull();
    expect(await w.alerts.get(`bank-exhausted#${FIRM}`)).toMatchObject({ level: 'critical' });
  });

  it('el paso 3 también resuelve bajo demanda y descarta lo no disponible', async () => {
    const byTitle = Object.fromEntries([
      ...Array.from({ length: 7 }, (_, i) => [`Tema ${i + 2}`, ambiguous] as const),
      ['Tema 9', notFound] as const,
    ]);
    const w = await unavailableWithBank(fakeResolver({ byTitle }), 2);
    const outcome = await w.contingency.resolve(FIRM);
    expect(outcome).toMatchObject({ action: 'replaced', step: 3, to: w.ids[9] });
    expect(outcome.discarded?.filter((d) => d.step === 3)).toEqual([
      {
        step: 3,
        entryId: w.ids[8],
        verdict: 'unavailable',
        reason: 'not-found',
        source: 'resolved',
      },
    ]);
  });

  it.each(['timeout', 'rate-limited', 'auth', 'outage'] as const)(
    'una falla técnica (%s) en medio del banco corta la fecha sin consumir ni descartar',
    async (error) => {
      const resolver = fakeResolver({
        byTitle: { 'Tema 2': notFound, 'Tema 3': [failure(error, 3_600_000), available(3)] },
      });
      const w = await unavailableWithBank(resolver);
      const outcome = await w.contingency.resolve(FIRM);
      expect(outcome).toMatchObject({
        action: 'none',
        reason: 'falla-tecnica',
        technical: error,
        discarded: [expect.objectContaining({ position: 1, verdict: 'unavailable' })],
      });
      expect(outcome.bankExhausted).toBeUndefined();
      expect(resolver.calls.map((q) => q.title)).toEqual(['Tema 2', 'Tema 3']);
      expect((await dayOf(w.store, FIRM))?.entryId).toBe(w.ids[0]);
      expect((await w.store.get('BANK', 'current'))?.data).toEqual({ entryIds: w.bank });
      const check = await w.alerts.get(`contingency-check-failed#${FIRM}`);
      if (error === 'rate-limited') {
        expect(check).toBeNull();
        expect((await readSpotifyBlockOf(w.store))?.toISOString()).toBe(
          new Date(AFTER_CLOSE.getTime() + 3_600_000).toISOString(),
        );
        // Mientras dure el bloqueo no se llama a nadie.
        expect(await w.contingency.resolve(FIRM)).toMatchObject({ technical: 'rate-limited' });
        expect(resolver.calls).toHaveLength(2);
        w.clock.now = new Date(AFTER_CLOSE.getTime() + 3_600_001);
      } else {
        expect(check).toMatchObject({ level: 'operational', status: 'open' });
      }
      // En el próximo tick se reintenta desde el principio y usa el segundo respaldo.
      expect(await w.contingency.resolve(FIRM)).toMatchObject({
        action: 'replaced',
        step: 2,
        position: 2,
        to: w.bank[1],
      });
      expect((await w.store.get('BANK', 'current'))?.data).toEqual({
        entryIds: w.bank.filter((id) => id !== w.bank[1]),
      });
      if (error !== 'rate-limited') {
        expect(await w.alerts.get(`contingency-check-failed#${FIRM}`)).toMatchObject({
          status: 'resolved',
        });
      }
    },
  );

  it('sin presupuesto de solicitudes no resuelve ni consume: se retoma en el próximo tick', async () => {
    const resolver = fakeResolver({ requests: 3 });
    const w = await unavailableWithBank(resolver);
    const limited = createContingency({
      store: w.store,
      service: w.service,
      catalog: w.catalog,
      resolver,
      now: () => w.clock.now,
      maxRequests: 2,
    });
    expect(await limited.resolve(FIRM)).toMatchObject({
      action: 'none',
      reason: 'falla-tecnica',
      technical: 'budget',
    });
    expect((await w.store.get('BANK', 'current'))?.data).toEqual({ entryIds: w.bank });
    expect(await w.alerts.get(`contingency-check-failed#${FIRM}`)).toBeNull();
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ action: 'replaced', position: 1 });
  });

  it('un respaldo ya confirmado no disponible se descarta sin resolverlo', async () => {
    const resolver = fakeResolver();
    const w = await unavailableWithBank(resolver);
    await setAvailability(w.store, 'rec_2', 'unavailable', { lastReason: 'not-playable' });
    const outcome = await w.contingency.resolve(FIRM);
    expect(outcome).toMatchObject({ action: 'replaced', position: 2, to: w.bank[1] });
    expect(outcome.discarded).toEqual([
      {
        step: 2,
        position: 1,
        entryId: w.bank[0],
        verdict: 'unavailable',
        reason: 'not-playable',
        source: 'stored',
      },
    ]);
    expect(resolver.calls.map((q) => q.title)).toEqual(['Tema 3']);
  });

  it('las reglas se ensayan antes de resolver: lo que no las pasa no consulta a Spotify', async () => {
    const resolver = fakeResolver();
    const w = await unavailableWithBank(resolver);
    await w.service.setVeto('work', 'wrk_2', true, { reason: 'prueba' });
    expect(await w.contingency.resolve(FIRM)).toMatchObject({ position: 2, to: w.bank[1] });
    expect(resolver.calls.map((q) => q.title)).toEqual(['Tema 3']);
  });
});

async function readSpotifyBlockOf(store: EditorialStore) {
  const item = await store.get('JOB', 'SPOTIFY#block');
  const until = (item?.data as { until?: string } | undefined)?.until;
  return until ? new Date(until) : null;
}

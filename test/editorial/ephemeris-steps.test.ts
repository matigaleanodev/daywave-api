/**
 * Reverificación y reservas de efemérides dentro del tick editorial existente (sesión 08,
 * política 1.2 §5). Sin proveedores reales: el verificador es un doble.
 */
import { describe, expect, it } from 'vitest';
import { createAlertService } from '../../src/editorial/alerts.ts';
import {
  closeInstantFor,
  createReserveStep,
  createReverifyStep,
  REVERIFY_CHECK_MS,
  REVERIFY_TOTAL_MS,
  reverifyDeadline,
  type EphemerisRecheck,
  type RecheckOutcome,
} from '../../src/editorial/ephemeris-steps.ts';
import type { EditorialStore } from '../../src/editorial/store.ts';
import {
  orderSteps,
  TICK_STEPS,
  type EditorialTickStep,
  type TickContext,
} from '../../src/editorial/tick.ts';
import type { Day } from '../../src/editorial/types.ts';
import { DEFAULT_CLOSE_CONFIG } from '../../src/editorial/weekly-close.ts';
import type { Ephemeris } from '../../src/ephemeris/model.ts';
import { createEphemerisRepository } from '../../src/ephemeris/repository.ts';
import { createEphemerisService } from '../../src/ephemeris/service.ts';
import type { TimeBudget } from '../../src/shared/time-budget.ts';
import { EDITORIAL_MARKER } from '../../src/tracks/legacy-guard.ts';
import { seedEphemeris, verifiedEphemeris } from '../support/ephemeris-editorial.ts';
import { work, world } from '../support/editorial.ts';

const DATE = '2027-05-21'; // viernes: plazo de reverificación 13/5 10:00Z, desde el 6/5 10:00Z
const NEAR = '2027-05-11';

async function activate(store: EditorialStore) {
  if (await store.get(EDITORIAL_MARKER.pk, EDITORIAL_MARKER.date)) return;
  await store.transact([
    {
      type: 'put',
      item: { ...EDITORIAL_MARKER, version: 1, data: { activatedAt: 'x' } },
      expect: 'absent',
    },
  ]);
}

function setup(works = [work(2)]) {
  const w = world(works);
  const repository = createEphemerisRepository(w.store);
  const ephemerides = createEphemerisService({
    store: w.store,
    catalog: w.catalog,
    now: () => w.clock.now,
  });
  const alerts = createAlertService({ store: w.store, now: () => w.clock.now });
  const calls: string[] = [];
  let answer: RecheckOutcome = 'confirmed';
  let during: (() => Promise<void>) | undefined;
  const recheck: EphemerisRecheck = async (eph) => {
    calls.push(eph.id);
    await during?.();
    return { outcome: answer };
  };
  const reverify = createReverifyStep({
    store: w.store,
    service: w.service,
    repository,
    ephemerides,
    recheck,
  });
  const reserve = createReserveStep({ store: w.store, service: w.service, repository });
  const ctx = (): TickContext => ({
    now: w.clock.now,
    tickId: 't',
    budget: { ensure: () => undefined, remainingMs: () => 60_000 } as unknown as TimeBudget,
    alerts,
    log: () => undefined,
  });
  return {
    ...w,
    repository,
    ephemerides,
    alerts,
    calls,
    ctx,
    recheck,
    reverify: () => reverify.run(ctx()),
    reserve: () => reserve.run(ctx()),
    answer: (outcome: RecheckOutcome) => (answer = outcome),
    during: (fn: () => Promise<void>) => (during = fn),
    stored: async (id: string) => (await repository.get(id))?.ephemeris as Ephemeris,
    day: async (date = DATE) => (await w.store.get('DAY', date))?.data as Day | undefined,
    open: async (kind: string) => (await alerts.list()).filter((a) => a.kind === kind),
  };
}

describe('plazo de reverificación', () => {
  it('antes del cierre de su semana y nunca más tarde que siete días antes', () => {
    expect(closeInstantFor(DATE, DEFAULT_CLOSE_CONFIG).toISOString()).toBe(
      '2027-05-15T23:00:00.000Z',
    );
    expect(new Date(reverifyDeadline(DATE, DEFAULT_CLOSE_CONFIG)).toISOString()).toBe(
      '2027-05-13T10:00:00.000Z',
    );
    // Con cierre los miércoles, un domingo queda protegido antes de sus siete días.
    const wednesday = { ...DEFAULT_CLOSE_CONFIG, weekday: 3 };
    expect(new Date(reverifyDeadline('2027-05-23', wednesday)).toISOString()).toBe(
      closeInstantFor('2027-05-23', wednesday).toISOString(),
    );
    expect(closeInstantFor('2027-05-23', wednesday).toISOString()).toBe('2027-05-12T23:00:00.000Z');
  });
});

describe('paso reverify del tick', () => {
  it('reverifica una efeméride usada dentro de su plazo, una sola vez', async () => {
    const t = setup();
    await activate(t.store);
    const eph = await seedEphemeris(t.store, verifiedEphemeris(2));
    await t.service.reserveDate(DATE, eph.id);
    t.clock.now = new Date('2027-05-01T12:00:00Z');
    expect((await t.reverify()).counts).toMatchObject({ notDue: 1, checked: 0 });
    t.clock.now = new Date('2027-05-07T12:00:00Z');
    expect((await t.reverify()).counts).toMatchObject({ checked: 1 });
    expect((await t.stored(eph.id)).lastCheck).toMatchObject({ outcome: 'confirmed' });
    await t.reverify();
    t.clock.now = new Date('2027-05-09T12:00:00Z');
    expect((await t.reverify()).counts).toMatchObject({ fresh: 1, checked: 0 });
    expect(t.calls).toEqual([eph.id]);
    expect((await t.day())?.reservedFor).toEqual([eph.id]);
  });

  it('un proveedor caído no invalida; se reintenta y, vencido el plazo, avisa una vez', async () => {
    const t = setup();
    await activate(t.store);
    const eph = await seedEphemeris(t.store, verifiedEphemeris(2));
    await t.service.reserveDate(DATE, eph.id);
    t.answer('unavailable');
    t.clock.now = new Date('2027-05-12T12:00:00Z');
    await t.reverify();
    t.clock.now = new Date('2027-05-12T14:00:00Z');
    await t.reverify();
    expect(t.calls).toHaveLength(1);
    expect((await t.stored(eph.id)).status).toBe('verified');
    t.clock.now = new Date('2027-05-13T12:00:00Z');
    await t.reverify();
    await t.reverify();
    expect(t.calls).toHaveLength(2);
    expect(await t.open('ephemeris-reverify-overdue')).toHaveLength(1);
    expect((await t.day())?.reservedFor).toEqual([eph.id]);
    t.answer('confirmed');
    t.clock.now = new Date('2027-05-13T19:00:00Z');
    await t.reverify();
    expect(await t.open('ephemeris-reverify-overdue')).toEqual([]);
  });

  it('una contradicción confirmada libera la reserva y avisa por la canción sin retirarla', async () => {
    const t = setup([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' }), work(3)]);
    await activate(t.store);
    await t.service.assign(NEAR, await t.approved(1));
    const used = await seedEphemeris(t.store, verifiedEphemeris(2));
    const exception = { kind: 'E-1' as const, reason: '30 años', ephemerisId: used.id };
    const entryId = await t.approved(2);
    await t.service.assign(DATE, entryId, { exception });
    const reserved = await seedEphemeris(
      t.store,
      verifiedEphemeris(3, {
        day: 22,
        sources: verifiedEphemeris(3).sources.map((s) => ({
          ...s,
          value: { ...s.value, day: 22 },
        })),
      }),
    );
    await t.service.reserveDate('2027-05-22', reserved.id);
    t.answer('contradicted');
    t.clock.now = new Date('2027-05-07T12:00:00Z');
    const result = await t.reverify();
    expect(result.counts).toMatchObject({ invalidated: 2, released: 1 });
    expect((await t.stored(used.id)).status).toBe('pending');
    expect((await t.day('2027-05-22'))?.reservedFor).toBeUndefined();
    expect((await t.day())?.entryId).toBe(entryId);
    expect((await t.projected()).map((p) => (p as { date: string }).date)).toContain(DATE);
    const [alert] = await t.open('ephemeris-invalidated');
    expect(alert).toMatchObject({
      date: DATE,
      detail: { ephemerisId: used.id, holdsWithoutException: false },
    });
    expect(alert?.summary).not.toContain('Tema');
    expect(await t.open('reservation-released')).toHaveLength(1);
    const before = (await t.alerts.list({ status: 'all' })).length;
    await t.reverify();
    expect((await t.alerts.list({ status: 'all' })).length).toBe(before);
    expect(
      (await t.service.history({ date: '2027-05-22' })).filter(
        (e) => e.action === 'reservation-released',
      ),
    ).toHaveLength(1);
  });

  it('una decisión de Mati contradicha no cambia sola: queda verificada y se le avisa', async () => {
    const t = setup();
    await activate(t.store);
    const eph = await seedEphemeris(t.store, verifiedEphemeris(2, { statusBasis: 'mati' }));
    await t.service.reserveDate(DATE, eph.id);
    t.answer('contradicted');
    t.clock.now = new Date('2027-05-07T12:00:00Z');
    await t.reverify();
    expect((await t.stored(eph.id)).status).toBe('verified');
    expect((await t.day())?.reservedFor).toEqual([eph.id]);
    expect(await t.open('ephemeris-contradicted')).toHaveLength(1);
  });

  it('un cambio manual simultáneo gana sobre el resultado automático', async () => {
    const t = setup();
    await activate(t.store);
    const eph = await seedEphemeris(t.store, verifiedEphemeris(2));
    await t.service.reserveDate(DATE, eph.id);
    t.during(async () => {
      await seedEphemeris(t.store, { ...eph, revision: 2, statusBasis: 'mati', label: 'Mati' });
    });
    t.answer('contradicted');
    t.clock.now = new Date('2027-05-07T12:00:00Z');
    const result = await t.reverify();
    expect(result).toMatchObject({ status: 'partial', more: true, counts: { conflicts: 1 } });
    expect(await t.stored(eph.id)).toMatchObject({ status: 'verified', statusBasis: 'mati' });
    expect((await t.day())?.reservedFor).toEqual([eph.id]);
  });

  it('una efeméride que Mati rechazó libera su reserva sin consultar proveedores', async () => {
    const t = setup();
    await activate(t.store);
    const eph = await seedEphemeris(t.store, verifiedEphemeris(2));
    await t.service.reserveDate(DATE, eph.id);
    await seedEphemeris(t.store, { ...eph, status: 'rejected', statusBasis: 'mati' });
    t.clock.now = new Date('2027-04-25T12:00:00Z');
    await t.reverify();
    expect(t.calls).toEqual([]);
    expect((await t.day())?.reservedFor).toBeUndefined();
  });
});

describe('paso reverify: validez por uso y decisiones de Mati', () => {
  const demote = (t: ReturnType<typeof setup>, id: string) =>
    t.ephemerides.setPriority(id, 2027, 'P2', { reason: 'ya no es del núcleo' });

  it('una P1 que Mati baja a P2 libera su reserva y avisa una sola vez', async () => {
    const t = setup();
    await activate(t.store);
    const eph = await seedEphemeris(t.store, verifiedEphemeris(2));
    await t.service.reserveDate(DATE, eph.id);
    await demote(t, eph.id);
    expect((await t.stored(eph.id)).status).toBe('verified');
    t.clock.now = new Date('2027-04-25T12:00:00Z');
    const result = await t.reverify();
    expect(result.counts).toMatchObject({ invalidated: 1, released: 1 });
    expect((await t.day())?.reservedFor).toBeUndefined();
    const [alert] = await t.open('reservation-released');
    expect(alert).toMatchObject({ date: DATE, detail: { ephemerisId: eph.id } });
    expect(alert?.summary).toContain('prioridad');
    const before = (await t.alerts.list({ status: 'all' })).length;
    await t.reverify();
    expect((await t.alerts.list({ status: 'all' })).length).toBe(before);
    expect(
      (await t.service.history({ date: DATE })).filter((e) => e.action === 'reservation-released'),
    ).toHaveLength(1);
  });

  it('una E-1 cuya efeméride baja a P2 avisa una vez y no retira la canción', async () => {
    const t = setup([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    await activate(t.store);
    await t.service.assign(NEAR, await t.approved(1));
    const eph = await seedEphemeris(t.store, verifiedEphemeris(2));
    const entryId = await t.approved(2);
    await t.service.assign(DATE, entryId, {
      exception: { kind: 'E-1', reason: '30 años', ephemerisId: eph.id },
    });
    await demote(t, eph.id);
    t.clock.now = new Date('2027-04-25T12:00:00Z');
    await t.reverify();
    await t.reverify();
    const alerts = await t.open('ephemeris-invalidated');
    expect(alerts).toEqual([
      expect.objectContaining({
        date: DATE,
        detail: expect.objectContaining({ ephemerisId: eph.id, holdsWithoutException: false }),
      }),
    ]);
    expect(await t.day()).toMatchObject({ entryId, exception: { kind: 'E-1' } });
  });

  it('una liberación tardía no pisa la reverificación de Mati hecha después de la lectura', async () => {
    const t = setup();
    await activate(t.store);
    const eph = await seedEphemeris(t.store, verifiedEphemeris(2));
    await t.service.reserveDate(DATE, eph.id);
    const rejected = await seedEphemeris(t.store, {
      ...eph,
      revision: 2,
      status: 'rejected',
      statusBasis: 'mati',
    });
    // El paso lee la efeméride rechazada y, antes de liberar, Mati la vuelve a verificar.
    const repository = {
      get: async (id: string) => {
        const found = await t.repository.get(id);
        await seedEphemeris(t.store, { ...rejected, revision: 3, status: 'verified' });
        return found;
      },
      occurrences: t.repository.occurrences,
    };
    const step = createReverifyStep({
      store: t.store,
      service: t.service,
      repository,
      ephemerides: t.ephemerides,
      recheck: t.recheck,
    });
    t.clock.now = new Date('2027-04-25T12:00:00Z');
    const result = await step.run(t.ctx());
    expect(result.counts).toMatchObject({ released: 0, conflicts: 1 });
    expect((await t.day())?.reservedFor).toEqual([eph.id]);
    expect(await t.open('reservation-released')).toEqual([]);
  });

  it('la reverificación tiene un tope total por tick: lo que no entra queda para el próximo', async () => {
    const t = setup();
    await activate(t.store);
    for (let n = 2; n <= 11; n += 1) {
      const eph = await seedEphemeris(t.store, verifiedEphemeris(n));
      await t.service.reserveDate(DATE, eph.id);
    }
    let elapsed = 0;
    const step = createReverifyStep({
      store: t.store,
      service: t.service,
      repository: t.repository,
      ephemerides: t.ephemerides,
      // Proveedores colgados: cada consulta agota su plazo entero.
      recheck: async (_eph, { deadline }) => {
        expect(deadline - elapsed).toBe(REVERIFY_CHECK_MS);
        elapsed += REVERIFY_CHECK_MS;
        return { outcome: 'unavailable' };
      },
      clock: () => elapsed,
    });
    t.clock.now = new Date('2027-05-07T12:00:00Z');
    const result = await step.run(t.ctx());
    const fits = Math.floor(REVERIFY_TOTAL_MS / REVERIFY_CHECK_MS);
    expect(elapsed).toBeLessThanOrEqual(REVERIFY_TOTAL_MS);
    expect(result).toMatchObject({
      status: 'partial',
      more: true,
      counts: { checked: fits, deferred: 10 - fits },
    });
  });
});

describe('paso reserve del tick', () => {
  it('reserva las P1 verificadas al entrar en la ventana de 30 días, una vez', async () => {
    const t = setup([work(2), work(3)]);
    await activate(t.store);
    const p1 = await seedEphemeris(t.store, verifiedEphemeris(2));
    await seedEphemeris(
      t.store,
      verifiedEphemeris(3, { status: 'pending', identity: 'work|wrk_3|pending' }),
    );
    t.clock.now = new Date('2027-04-10T12:00:00Z');
    expect((await t.reserve()).counts).toMatchObject({ candidates: 0 });
    expect(await t.day()).toBeUndefined();
    t.clock.now = new Date('2027-04-25T12:00:00Z');
    expect((await t.reserve()).counts).toMatchObject({ reserved: 1 });
    expect(await t.day()).toMatchObject({ reservedFor: [p1.id], reservation: { actor: 'system' } });
    expect((await t.reserve()).counts).toMatchObject({ reserved: 0, already: 1 });
    // Si Mati la libera, el paso no la vuelve a crear.
    await t.service.releaseReservation(DATE, {}, { reason: 'no la quiero' });
    // Se informa aparte (D3-8): no es un conflicto ni una reserva vigente.
    expect((await t.reserve()).counts).toMatchObject({
      reserved: 0,
      already: 0,
      conflicts: 0,
      releasedBefore: 1,
    });
    expect(await t.day()).not.toHaveProperty('reservedFor');
    expect(await t.store.list('TRACK')).toEqual([]);
  });

  it('una fecha con otra canción no se toca: queda como información, sin duplicar avisos', async () => {
    const t = setup([work(1), work(2)]);
    const entryId = await t.approved(1);
    await t.service.assign(DATE, entryId);
    await seedEphemeris(t.store, verifiedEphemeris(2));
    t.clock.now = new Date('2027-04-25T12:00:00Z');
    await t.reserve();
    await t.reserve();
    expect((await t.day())?.entryId).toBe(entryId);
    expect((await t.day())?.reservedFor).toBeUndefined();
    expect(await t.open('ephemeris-date-taken')).toHaveLength(1);
  });

  it('no reserva fechas protegidas por el cierre', async () => {
    const t = setup();
    await activate(t.store);
    await seedEphemeris(t.store, verifiedEphemeris(2));
    t.clock.now = new Date('2027-05-15T23:30:00Z');
    expect((await t.reserve()).counts).toMatchObject({ protected: 1, reserved: 0 });
    expect(await t.day()).toBeUndefined();
  });

  it('sin modelo editorial activo no escribe', async () => {
    const t = setup();
    await seedEphemeris(t.store, verifiedEphemeris(2));
    t.clock.now = new Date('2027-04-25T12:00:00Z');
    expect(await t.reserve()).toEqual({ status: 'skipped' });
    expect(await t.reverify()).toEqual({ status: 'skipped' });
  });
});

describe('orden del tick', () => {
  it('reverify va antes del cierre; reserve y collect, al final', () => {
    expect(TICK_STEPS).toEqual([
      'reverify',
      'close',
      'revalidate',
      'availability',
      'contingency',
      'bank',
      'reserve',
      'collect',
      'curate',
    ]);
    const step = (name: EditorialTickStep['name']): EditorialTickStep => ({
      name,
      run: () => Promise.resolve({ status: 'ok' }),
    });
    expect(
      orderSteps([step('reserve'), step('close'), step('reverify')]).map((s) => s.name),
    ).toEqual(['reverify', 'close', 'reserve']);
  });
});

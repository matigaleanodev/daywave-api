import { describe, expect, it } from 'vitest';
import {
  createContingency,
  type Contingency,
  type ContingencyOutcome,
} from '../../src/editorial/contingency.ts';
import {
  createCloseStep,
  createContingencyStep,
  createRevalidateStep,
  type StepAlert,
} from '../../src/editorial/editorial-steps.ts';
import { createAlertService, type AlertService } from '../../src/editorial/alerts.ts';
import type { TickContext } from '../../src/editorial/tick.ts';
import type { TimeBudget } from '../../src/shared/time-budget.ts';
import type { EditorialStore } from '../../src/editorial/store.ts';
import { setCloseConfig } from '../../src/editorial/weekly-close.ts';
import { work, world } from '../support/editorial.ts';
import { fakeResolver } from './support/playback.ts';

const AFTER_CLOSE = new Date('2027-02-06T23:30:00Z');

/** Avisos en memoria con la semántica de alerts.ts: abrir una vez, sincronizar por tipo. */
function alerts() {
  const open = new Map<string, StepAlert>();
  const raised: string[] = [];
  return {
    open,
    raised,
    async raise(input: StepAlert) {
      if (!open.has(input.key)) raised.push(input.key);
      open.set(input.key, input);
    },
    async resolve(key: string) {
      open.delete(key);
    },
    async sync(kind: string, inputs: StepAlert[]) {
      const keys = new Set(inputs.map((i) => i.key));
      for (const [key, alert] of open) if (alert.kind === kind && !keys.has(key)) open.delete(key);
      for (const input of inputs) await this.raise(input);
    },
  };
}

function context(now: Date, sink = alerts()): TickContext & { sink: ReturnType<typeof alerts> } {
  const budget = { remainingMs: () => 60_000 } as unknown as TimeBudget;
  const service = sink as unknown as AlertService;
  return { now, tickId: 't', budget, alerts: service, log: () => undefined, sink };
}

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
  const contingency = createContingency({
    ...w,
    resolver: fakeResolver(),
    now: () => w.clock.now,
  });
  const steps = {
    close: createCloseStep({ store: w.store, contingency }),
    revalidate: createRevalidateStep({ store: w.store, service: w.service }),
    contingency: createContingencyStep({ store: w.store, contingency }),
  };
  return { ...w, ids, steps };
}

const closes = async (store: EditorialStore) => (await store.list('JOB')).map((j) => j.date);

describe('paso de cierre semanal', () => {
  it('sin el modelo activo no hace nada ni escribe', async () => {
    const w = await setup(1);
    w.clock.now = AFTER_CLOSE;
    const before = w.store.snapshot();
    for (const step of Object.values(w.steps)) {
      expect((await step.run(context(AFTER_CLOSE))).status).toBe('skipped');
    }
    expect(w.store.snapshot()).toEqual(before);
  });

  it('cierra una sola vez y completa los huecos protegidos con la contingencia', async () => {
    const w = await setup(3);
    await w.service.assign('2027-02-09', w.ids[0]!);
    await setBank(w.store, [w.ids[1]!]);
    w.clock.now = AFTER_CLOSE;
    const ctx = context(AFTER_CLOSE);
    const first = await w.steps.close.run(ctx);
    expect(first).toMatchObject({ status: 'ok', counts: expect.objectContaining({ closed: 1 }) });
    expect(await closes(w.store)).toEqual(['CLOSE#2027-02-08']);
    // 8/2 desde el banco y 10/2 desde el catálogo (una aprobada libre).
    expect(
      (await w.store.list('ALERT')).filter((a) => a.date.startsWith('contingency-applied')),
    ).toHaveLength(2);
    expect(
      (await w.store.list('ALERT')).filter((a) => a.date.startsWith('x-post-changed')),
    ).toHaveLength(2);
    // Ticks siguientes: no repite el cierre ni los avisos.
    const again = await w.steps.close.run(ctx);
    expect(again.counts?.closed).toBe(0);
    expect(await closes(w.store)).toEqual(['CLOSE#2027-02-08']);
    expect(
      (await w.store.list('ALERT')).filter((a) => a.date.startsWith('contingency-applied')),
    ).toHaveLength(2);
    const events = await w.service.history();
    expect(events.filter((e) => e.action === 'closed')).toHaveLength(1);
  });

  it('el lunes no extiende la protección a un octavo día (P-06)', async () => {
    const w = await setup(1);
    await w.service.assign('2027-02-09', w.ids[0]!);
    const monday = new Date('2027-02-08T12:00:00Z');
    w.clock.now = monday;
    await w.steps.close.run(context(monday));
    expect(await closes(w.store)).toEqual(['CLOSE#2027-02-08']);
  });

  it('un cambio de horario rige desde el próximo cierre (P-16)', async () => {
    const w = await setup(1);
    await w.service.assign('2027-02-09', w.ids[0]!);
    await setCloseConfig(w.store, { weekday: 0, time: '05:00' }, w.clock.now);
    const saturdayNight = new Date('2027-02-06T23:30:00Z');
    w.clock.now = saturdayNight;
    await w.steps.close.run(context(saturdayNight));
    expect(await closes(w.store)).toEqual(['CLOSE#2027-02-01']);
    const sunday = new Date('2027-02-07T08:01:00Z');
    w.clock.now = sunday;
    await w.steps.close.run(context(sunday));
    expect(await closes(w.store)).toEqual(['CLOSE#2027-02-01', 'CLOSE#2027-02-08']);
  });

  it('si falla, avisa y no registra el cierre; el próximo tick lo retoma', async () => {
    const w = await setup(1);
    await w.service.assign('2027-02-09', w.ids[0]!);
    w.clock.now = AFTER_CLOSE;
    const broken = createCloseStep({
      store: w.store,
      contingency: {
        resolveFirm: () => Promise.reject(new Error('caída')),
      } as unknown as Parameters<typeof createCloseStep>[0]['contingency'],
    });
    const ctx = context(AFTER_CLOSE);
    await expect(broken.run(ctx)).rejects.toThrow('caída');
    expect([...ctx.sink.open.keys()]).toEqual(['close-failed#2027-02-08']);
    expect(await closes(w.store)).toEqual([]);
    await w.steps.close.run(ctx);
    expect(await closes(w.store)).toEqual(['CLOSE#2027-02-08']);
    expect(ctx.sink.open.has('close-failed#2027-02-08')).toBe(false);
  });
});

describe('pasos de revalidación y contingencia', () => {
  it('avisa huecos, fijadas comprometidas y revisiones, y los resuelve al corregirse', async () => {
    const w = await setup(3);
    await w.service.assign('2027-02-09', w.ids[0]!);
    await w.service.setPinned('2027-02-09', true);
    await w.service.assign('2027-02-12', w.ids[1]!);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    await w.service.revise(w.ids[1]!, {
      notes: { es: 'Otra nota inventada y suficientemente larga.' },
    });
    w.clock.now = AFTER_CLOSE;
    const ctx = context(AFTER_CLOSE);
    await w.steps.revalidate.run(ctx);
    expect(ctx.sink.open.get('pinned-compromised#2027-02-09')?.level).toBe('critical');
    expect(ctx.sink.open.get('review-due#2027-02-12')?.level).toBe('decision');
    expect(ctx.sink.open.get('schedule-gap#2027-02-10')?.level).toBe('critical');
    expect(ctx.sink.open.get('schedule-gap#2027-02-20')?.level).toBe('decision');
    for (const alert of ctx.sink.open.values()) {
      expect(alert.summary).not.toMatch(/Tema|Artista/);
    }
    const raised = ctx.sink.raised.length;
    await w.steps.revalidate.run(ctx);
    expect(ctx.sink.raised.length).toBe(raised);
    await w.service.setVeto('work', 'wrk_1', false, { reason: 'prueba' });
    await w.service.approve(w.ids[0]!).catch(() => undefined);
    await w.steps.revalidate.run(ctx);
    expect(ctx.sink.open.has('pinned-compromised#2027-02-09')).toBe(false);
  });

  it('sin alternativa avisa que no hay nada publicable, crítico si llega en 48 h', async () => {
    const w = await setup(1);
    await w.service.assign('2027-02-09', w.ids[0]!);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    const now = new Date('2027-02-07T12:00:00Z');
    w.clock.now = now;
    const ctx = context(now);
    await w.steps.contingency.run(ctx);
    expect(ctx.sink.open.get('nothing-publishable#2027-02-09')?.level).toBe('critical');
    expect(ctx.sink.open.get('nothing-publishable#2027-02-14')?.level).toBe('decision');
  });

  it('una fecha firme comprometida que choca con otro cambio también se avisa', async () => {
    const w = world([work(1)]);
    const stuck: ContingencyOutcome[] = [
      { date: '2027-02-09', action: 'none', reason: 'conflicto', causes: ['veto'] },
      // Un hueco con conflicto ya lo avisa la revalidación: no se duplica.
      { date: '2027-02-10', action: 'none', reason: 'conflicto', causes: [] },
    ];
    let outcomes = stuck;
    const contingency = { resolveFirm: () => Promise.resolve(outcomes) } as unknown as Contingency;
    await w.service.assign('2027-02-08', await w.approved(1));
    const step = createContingencyStep({ store: w.store, contingency });
    const real = createAlertService({ store: w.store, now: () => AFTER_CLOSE });
    const ctx: TickContext = {
      now: AFTER_CLOSE,
      tickId: 't',
      budget: { remainingMs: () => 60_000 } as unknown as TimeBudget,
      alerts: real,
      log: () => undefined,
    };
    expect(await step.run(ctx)).toMatchObject({ status: 'partial' });
    const open = (await real.list()).map((a) => a.key);
    expect(open).toEqual(['nothing-publishable#2027-02-09']);
    // Resuelto en un tick posterior: el aviso se cierra solo.
    outcomes = [{ date: '2027-02-09', action: 'kept', step: 1, reason: 'valida' }];
    await step.run(ctx);
    expect(await real.list()).toEqual([]);
  });

  it('con banco repone la fecha comprometida y cierra el aviso de hueco', async () => {
    const w = await setup(2);
    await w.service.assign('2027-02-09', w.ids[0]!);
    await setBank(w.store, [w.ids[1]!]);
    w.clock.now = AFTER_CLOSE;
    const ctx = context(AFTER_CLOSE);
    await w.steps.revalidate.run(ctx);
    expect(ctx.sink.open.has('schedule-gap#2027-02-10')).toBe(true);
    const result = await w.steps.contingency.run(ctx);
    expect(result.counts?.replaced).toBe(1);
    expect(ctx.sink.open.has('schedule-gap#2027-02-08')).toBe(false);
  });

  it('funciona con el servicio de avisos real: claves y detalles válidos, sin repetir', async () => {
    const w = await setup(3);
    await w.service.assign('2027-02-09', w.ids[0]!);
    await w.service.setPinned('2027-02-09', true);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    await setBank(w.store, [w.ids[1]!]);
    w.clock.now = AFTER_CLOSE;
    const real = createAlertService({ store: w.store, now: () => w.clock.now });
    const ctx: TickContext = {
      now: AFTER_CLOSE,
      tickId: 't',
      budget: { remainingMs: () => 60_000 } as unknown as TimeBudget,
      alerts: real,
      log: () => undefined,
    };
    for (let i = 0; i < 2; i += 1) {
      await w.steps.close.run(ctx);
      await w.steps.revalidate.run(ctx);
      await w.steps.contingency.run(ctx);
    }
    const open = await real.list();
    const kinds = new Set(open.map((a) => a.kind));
    expect(kinds).toEqual(
      new Set([
        'pinned-compromised',
        'contingency-applied',
        'bank-exhausted',
        'x-post-changed',
        'schedule-gap',
        'nothing-publishable',
      ]),
    );
    expect(open.filter((a) => a.kind === 'contingency-applied')).toHaveLength(2);
    expect(JSON.stringify(open)).not.toMatch(/Tema|Artista/);
  });
});

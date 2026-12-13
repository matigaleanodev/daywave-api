import { createCloseStep } from '../../src/editorial/editorial-steps.ts';
import { describe, expect, it } from 'vitest';
import { createAlertService, type AlertMessage } from '../../src/editorial/alerts.ts';
import { InMemoryEditorialStore, type Item } from '../../src/editorial/store.ts';
import {
  runEditorialTick,
  setTickEnabled,
  tickStatus,
  TICK_CONFIG,
  TICK_LOCK,
  TICK_STEP_MIN_MS,
  type EditorialTickStep,
  type TickContext,
} from '../../src/editorial/tick.ts';
import { createTimeBudget } from '../../src/shared/time-budget.ts';
import { EDITORIAL_MARKER } from '../../src/tracks/legacy-guard.ts';

const NOW = new Date('2027-01-09T23:00:00Z');
const MINUTE = 60_000;

const dump = async (store: InMemoryEditorialStore) =>
  (await Promise.all(['CONFIG', 'JOB', 'ALERT'].map((pk) => store.list(pk)))).flat();

const marker: Item = {
  ...EDITORIAL_MARKER,
  version: 1,
  data: { activatedAt: '2026-12-20T00:00:00Z' },
};
const enabled: Item = {
  ...TICK_CONFIG,
  version: 1,
  data: { enabled: true, actor: 'mati', reason: 'ensayo', at: '2026-12-30T00:00:00Z' },
};

function setup(items: Item[] = [marker, enabled], remainingMs = 10 * MINUTE) {
  const store = new InMemoryEditorialStore(items);
  const alerts = createAlertService({ store, now: () => NOW });
  const sent: AlertMessage[] = [];
  const logs: Record<string, unknown>[] = [];
  let ids = 0;
  const deps = {
    store,
    alerts,
    notifier: { publish: (m: AlertMessage) => (sent.push(m), Promise.resolve()) },
    budget: createTimeBudget({ deadlineMs: Date.now() + remainingMs, reserveMs: 0 }),
    lockTtlMs: 16 * MINUTE,
    now: () => NOW,
    newId: () => `id${(ids += 1)}`,
    log: (record: Record<string, unknown>) => logs.push(record),
  };
  return { store, alerts, sent, logs, deps };
}

function step(
  name: EditorialTickStep['name'],
  run: (ctx: TickContext) => Promise<Awaited<ReturnType<EditorialTickStep['run']>>> = () =>
    Promise.resolve({ status: 'ok' }),
  requires?: EditorialTickStep['requires'],
): EditorialTickStep & { calls: number } {
  const s = {
    name,
    calls: 0,
    ...(requires && { requires }),
    run: (ctx: TickContext) => {
      s.calls += 1;
      return run(ctx);
    },
  };
  return s;
}

describe('incidentes del tick', () => {
  it('avisa una sola vez si ya se registró el fallo específico del cierre', async () => {
    const { store, deps, alerts, sent } = setup();
    const close = createCloseStep({
      store,
      contingency: {
        resolveFirm: () => Promise.reject(new Error('fallo simulado')),
      } as unknown as Parameters<typeof createCloseStep>[0]['contingency'],
    });
    const report = await runEditorialTick({ ...deps, steps: [close] });
    expect(report.status).toBe('failed');
    expect((await alerts.list()).map((a) => a.kind)).toEqual(['close-failed']);
    expect(sent).toHaveLength(1);
  });
});

describe('guardas de activación', () => {
  it('sin modelo editorial no corre pasos ni escribe nada', async () => {
    const { store, deps } = setup([enabled]);
    const close = step('close');
    const before = await dump(store);
    const report = await runEditorialTick({ ...deps, steps: [close] });
    expect(report.status).toBe('inactive');
    expect(close.calls).toBe(0);
    expect(await dump(store)).toEqual(before);
    expect(await store.get(EDITORIAL_MARKER.pk, EDITORIAL_MARKER.date)).toBeNull();
  });

  it('con el modelo activo pero sin habilitación de Mati no escribe nada', async () => {
    const { store, deps } = setup([marker]);
    const close = step('close');
    const report = await runEditorialTick({ ...deps, steps: [close] });
    expect(report.status).toBe('disabled');
    expect(close.calls).toBe(0);
    expect(await dump(store)).toEqual([marker]);
  });

  it('deshabilitado de forma explícita tampoco corre', async () => {
    const off = { ...enabled, data: { ...(enabled.data as object), enabled: false } };
    const { deps } = setup([marker, off]);
    expect((await runEditorialTick({ ...deps, steps: [step('close')] })).status).toBe('disabled');
  });

  it('habilitar exige el modelo activo, motivo y --write', async () => {
    const empty = new InMemoryEditorialStore();
    await expect(setTickEnabled(empty, true, { reason: 'x', write: true })).rejects.toThrow(
      /carga inicial/,
    );
    const store = new InMemoryEditorialStore([marker]);
    await expect(setTickEnabled(store, true, { reason: ' ', write: true })).rejects.toThrow(
      /motivo/,
    );
    const dry = await setTickEnabled(store, true, { reason: 'carga verificada', write: false });
    expect(dry).toMatchObject({ changed: true, written: false });
    expect((await tickStatus(store, NOW)).enabled).toBe(false);
    const done = await setTickEnabled(store, true, {
      reason: 'carga verificada',
      write: true,
      now: () => NOW,
    });
    expect(done).toMatchObject({
      changed: true,
      written: true,
      config: { enabled: true, actor: 'mati' },
    });
    expect((await setTickEnabled(store, true, { reason: 'otra', write: true })).changed).toBe(
      false,
    );
    await setTickEnabled(store, false, { reason: 'pausa', write: true });
    expect(await tickStatus(store, NOW)).toMatchObject({ editorialModel: true, enabled: false });
    // Deshabilitar no exige el modelo activo.
    expect((await setTickEnabled(empty, false, { reason: 'x', write: true })).changed).toBe(false);
  });
});

describe('orden, aislamiento y resultados', () => {
  it('corre los pasos en orden fijo y comparte reloj, id y alertas', async () => {
    const { deps } = setup();
    const order: string[] = [];
    const seen: TickContext[] = [];
    const make = (name: EditorialTickStep['name']) =>
      step(name, (ctx) => {
        order.push(name);
        seen.push(ctx);
        return Promise.resolve({ status: 'ok', counts: { checked: 2 } });
      });
    const report = await runEditorialTick({
      ...deps,
      steps: [
        make('bank'),
        make('contingency'),
        make('close'),
        make('availability'),
        make('revalidate'),
      ],
    });
    expect(order).toEqual(['close', 'revalidate', 'availability', 'contingency', 'bank']);
    expect(new Set(seen.map((c) => c.tickId)).size).toBe(1);
    expect(seen.every((c) => c.now.getTime() === NOW.getTime())).toBe(true);
    expect(report.status).toBe('completed');
    expect(report.steps.map((s) => [s.name, s.status, s.counts])).toEqual(
      ['close', 'revalidate', 'availability', 'contingency', 'bank'].map((n) => [
        n,
        'ok',
        { checked: 2 },
      ]),
    );
  });

  it('un paso que falla abre una alerta crítica, saltea a los que dependen y no frena al resto', async () => {
    const { deps, alerts, sent } = setup();
    const revalidate = step('revalidate', () => Promise.reject(new TypeError('Tema secreto 2027')));
    const contingency = step('contingency', undefined, ['revalidate']);
    const bank = step('bank');
    const report = await runEditorialTick({ ...deps, steps: [revalidate, contingency, bank] });
    expect(report.status).toBe('failed');
    expect(report.steps).toEqual([
      expect.objectContaining({ name: 'revalidate', status: 'failed', error: 'TypeError' }),
      expect.objectContaining({
        name: 'contingency',
        status: 'skipped',
        error: 'requires:revalidate',
      }),
      expect.objectContaining({ name: 'bank', status: 'ok' }),
    ]);
    expect(contingency.calls).toBe(0);
    expect(bank.calls).toBe(1);
    const open = await alerts.list();
    expect(open).toEqual([
      expect.objectContaining({ key: 'job-failed#revalidate', level: 'critical' }),
    ]);
    // El mensaje de error (que podría traer un título) no llega a la alerta ni al correo.
    expect(JSON.stringify(open)).not.toContain('Tema secreto');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).not.toContain('Tema secreto');
  });

  it('un paso salteado por dependencia también frena a los que dependen de él', async () => {
    const { deps } = setup();
    const revalidate = step('revalidate', () => Promise.reject(new Error('x')));
    const contingency = step('contingency', undefined, ['revalidate']);
    const bank = step('bank', undefined, ['contingency']);
    const report = await runEditorialTick({ ...deps, steps: [revalidate, contingency, bank] });
    expect(report.steps.map((s) => [s.name, s.status, s.error])).toEqual([
      ['revalidate', 'failed', 'Error'],
      ['contingency', 'skipped', 'requires:revalidate'],
      ['bank', 'skipped', 'requires:contingency'],
    ]);
    expect(bank.calls).toBe(0);
  });

  it('un paso que se saltea por decisión propia no frena a los que dependen de él', async () => {
    const { deps } = setup();
    const revalidate = step('revalidate', () => Promise.resolve({ status: 'skipped' }));
    const contingency = step('contingency', undefined, ['revalidate']);
    await runEditorialTick({ ...deps, steps: [revalidate, contingency] });
    expect(contingency.calls).toBe(1);
  });

  it('respeta la reserva para avisos: no empieza un paso que la consumiría', async () => {
    const { deps, sent, store } = setup();
    const budget = createTimeBudget({ deadlineMs: Date.now() + 40_000, reserveMs: 30_000 });
    const failing = step('close', () => Promise.reject(new Error('x')));
    const bank = step('bank');
    const report = await runEditorialTick({ ...deps, budget, steps: [failing, bank] });
    expect(report.steps.map((s) => s.status)).toEqual(['not-run', 'not-run']);
    expect(failing.calls + bank.calls).toBe(0);
    // Igual guarda el resultado y libera el candado.
    expect(await store.get('JOB', 'TICK#last')).not.toBeNull();
    expect(sent).toHaveLength(0);
  });

  it('cuando el paso vuelve a completarse, resuelve su alerta de fallo', async () => {
    const { deps, alerts } = setup();
    let fail = true;
    const bank = step('bank', () =>
      fail ? Promise.reject(new Error('x')) : Promise.resolve({ status: 'ok' }),
    );
    await runEditorialTick({ ...deps, steps: [bank] });
    expect(await alerts.list()).toHaveLength(1);
    fail = false;
    expect((await runEditorialTick({ ...deps, steps: [bank] })).status).toBe('completed');
    expect(await alerts.list()).toEqual([]);
  });

  it('acota el trabajo: sin presupuesto, los pasos quedan para el próximo tick', async () => {
    const { deps } = setup(undefined, TICK_STEP_MIN_MS - 1);
    const close = step('close');
    const bank = step('bank', undefined, ['close']);
    const report = await runEditorialTick({ ...deps, steps: [close, bank] });
    expect(report.steps.map((s) => s.status)).toEqual(['not-run', 'skipped']);
    expect(close.calls).toBe(0);
  });

  it('guarda el último resultado sin datos de ediciones y libera el candado', async () => {
    const { deps, store, logs } = setup();
    const close = step('close', () =>
      Promise.resolve({
        status: 'partial',
        more: true,
        counts: { closed: 1, title: 'x' as unknown as number },
      }),
    );
    await runEditorialTick({ ...deps, steps: [close] });
    const status = await tickStatus(store, NOW);
    expect(status.locked).toBe(false);
    expect(status.lastRun).toMatchObject({
      status: 'completed',
      steps: [{ name: 'close', status: 'partial', more: true, counts: { closed: 1 } }],
    });
    expect(logs.every((l) => typeof l.event === 'string' && typeof l.tickId === 'string')).toBe(
      true,
    );
    expect(JSON.stringify(logs)).not.toContain('"title"');
  });

  it('rechaza pasos repetidos o desconocidos', async () => {
    const { deps } = setup();
    await expect(
      runEditorialTick({ ...deps, steps: [step('bank'), step('bank')] }),
    ).rejects.toThrow(/repetido/);
    await expect(
      runEditorialTick({ ...deps, steps: [step('ephemerides' as never)] }),
    ).rejects.toThrow(/desconocido/);
  });
});

describe('concurrencia e interrupciones', () => {
  it('un segundo tick con el candado vigente no corre nada', async () => {
    const { deps, store } = setup();
    let release!: () => void;
    const slow = step(
      'close',
      () => new Promise((resolve) => (release = () => resolve({ status: 'ok' }))),
    );
    const first = runEditorialTick({ ...deps, steps: [slow] });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const other = step('close');
    const second = await runEditorialTick({ ...deps, newId: () => 'otro', steps: [other] });
    expect(second.status).toBe('busy');
    expect(other.calls).toBe(0);
    release();
    expect((await first).status).toBe('completed');
    expect((await tickStatus(store, NOW)).locked).toBe(false);
  });

  it('dos ticks que arrancan juntos: uno solo toma el candado', async () => {
    const { deps } = setup();
    const a = step('close');
    const b = step('close');
    const reports = await Promise.all([
      runEditorialTick({ ...deps, newId: () => 'a', steps: [a] }),
      runEditorialTick({ ...deps, newId: () => 'b', steps: [b] }),
    ]);
    expect(reports.map((r) => r.status).sort()).toEqual(['busy', 'completed']);
    expect(a.calls + b.calls).toBe(1);
  });

  it('un candado de un tick muerto vence y el siguiente retoma', async () => {
    const stale: Item = {
      ...TICK_LOCK,
      version: 3,
      data: {
        owner: 'tick_muerto',
        acquiredAt: '2027-01-09T21:00:00.000Z',
        expiresAt: '2027-01-09T21:16:00.000Z',
      },
    };
    const { deps } = setup([marker, enabled, stale]);
    const close = step('close');
    expect((await runEditorialTick({ ...deps, steps: [close] })).status).toBe('completed');
    expect(close.calls).toBe(1);
  });

  it('un candado vigente de otro dueño bloquea aunque el registro sea viejo', async () => {
    const live: Item = {
      ...TICK_LOCK,
      version: 3,
      data: {
        owner: 'tick_vivo',
        acquiredAt: '2027-01-09T22:55:00.000Z',
        expiresAt: '2027-01-09T23:11:00.000Z',
      },
    };
    const { deps } = setup([marker, enabled, live]);
    expect((await runEditorialTick({ ...deps, steps: [step('close')] })).status).toBe('busy');
  });

  it('un fallo de SNS marca el tick como fallido sin perder la alerta', async () => {
    const { deps, alerts } = setup();
    const bank = step('bank', async (ctx) => {
      await ctx.alerts.raise({
        kind: 'bank-short',
        key: 'bank-short',
        level: 'decision',
        summary: 'Faltan 2 reservas',
      });
      return { status: 'partial' };
    });
    const report = await runEditorialTick({
      ...deps,
      notifier: {
        publish: () =>
          Promise.reject(Object.assign(new Error(), { name: 'KMSThrottlingException' })),
      },
      steps: [bank],
    });
    expect(report.status).toBe('failed');
    expect(report.notifications).toEqual({
      status: 'failed',
      alerts: 1,
      error: 'KMSThrottlingException',
    });
    expect(await alerts.get('bank-short')).toMatchObject({
      status: 'open',
      notification: { pending: true },
    });
  });
});

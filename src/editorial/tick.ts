/**
 * Tick editorial horario: coordina cierre semanal, revalidación, disponibilidad, contingencia y
 * banco, y después envía los avisos pendientes. Es idempotente: cada paso lo es, y repetir una
 * hora (reintento del Scheduler o ejecución interrumpida) solo retoma lo que faltaba.
 *
 * Guardas antes de cualquier escritura:
 * - Sin `CONFIG/editorial-model` (la carga inicial todavía no asignó nada) no hace nada: así nunca
 *   activa el modelo editorial en una tabla sin carga, porque la primera asignación lo activaría.
 * - Sin `CONFIG/editorial-tick` habilitado por Mati (`editorial tick enable`) tampoco: habilitar
 *   el Scheduler no alcanza para que el tick escriba.
 * - Un candado con vencimiento (`JOB/LOCK#tick`) evita dos ticks a la vez; si uno muere, vence.
 *
 * Los logs llevan nombres de pasos, estados, recuentos y nombres de error: nunca títulos.
 */
import { randomBytes } from 'node:crypto';
import { TimeBudgetExhaustedError, type TimeBudget } from '../shared/time-budget.ts';
import { EDITORIAL_MARKER } from '../tracks/legacy-guard.ts';
import type { AlertNotifier, AlertService, FlushResult } from './alerts.ts';
import { EditorialConflictError, type EditorialStore, type Item } from './store.ts';

export const TICK_CONFIG = { pk: 'CONFIG', date: 'editorial-tick' } as const;
export const TICK_LOCK = { pk: 'JOB', date: 'LOCK#tick' } as const;
export const TICK_LAST = { pk: 'JOB', date: 'TICK#last' } as const;

/**
 * Orden fijo: la reverificación de efemérides va antes del cierre (política 1.2 §5); el cierre y
 * la revalidación detectan, la contingencia corrige, el banco repone; las reservas de efemérides
 * y la recopilación mensual van al final y nunca tocan lo programado. El curador autónomo cierra
 * el tick: solo completa fechas sin edición y respaldos, con el tiempo que dejan los demás pasos.
 */
export const TICK_STEPS = [
  'reverify',
  'close',
  'revalidate',
  'availability',
  'contingency',
  'bank',
  'reserve',
  'collect',
  'curate',
] as const;
export type TickStepName = (typeof TICK_STEPS)[number];

/** Tiempo mínimo para empezar un paso; el resto queda para el próximo tick. */
export const TICK_STEP_MIN_MS = 15_000;

export type LogFields = Record<string, string | number | boolean>;

export interface TickContext {
  /** Instante del tick: todos los pasos razonan con el mismo reloj. */
  now: Date;
  tickId: string;
  budget: TimeBudget;
  alerts: AlertService;
  /** Log estructurado; los campos no pueden llevar títulos ni artistas. */
  log(event: string, fields?: LogFields): void;
}

export interface TickStepResult {
  status: 'ok' | 'partial' | 'skipped';
  counts?: Record<string, number>;
  /** Quedó trabajo para el próximo tick (trabajo acotado). */
  more?: boolean;
}

/** Un paso ya registró un incidente más específico que el aviso técnico genérico. */
export class ReportedEditorialStepError extends Error {
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : 'Falló el paso editorial');
    this.name = error instanceof Error ? error.name : 'Error';
  }
}

export interface EditorialTickStep {
  name: TickStepName;
  /** Si alguno falló o no corrió, este paso se saltea. */
  requires?: readonly TickStepName[];
  run(context: TickContext): Promise<TickStepResult>;
}

export type StepStatus = TickStepResult['status'] | 'failed' | 'not-run';

export interface StepReport {
  name: TickStepName;
  status: StepStatus;
  counts?: Record<string, number>;
  more?: boolean;
  error?: string;
  durationMs: number;
}

export type TickStatus = 'inactive' | 'disabled' | 'busy' | 'completed' | 'failed';

export interface TickReport {
  tickId: string;
  status: TickStatus;
  startedAt: string;
  finishedAt: string;
  steps: StepReport[];
  notifications?: FlushResult;
  /** Un incidente técnico no quedó registrado ni avisado por la vía editorial. */
  technicalFailure?: true;
}

export interface TickConfig {
  enabled: boolean;
  actor: 'mati';
  reason: string;
  at: string;
}

interface LockData {
  owner: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface TickDependencies {
  store: EditorialStore;
  alerts: AlertService;
  notifier: AlertNotifier;
  steps: readonly EditorialTickStep[];
  budget: TimeBudget;
  /** Mayor que la duración máxima de la invocación: nunca vence con el tick vivo. */
  lockTtlMs: number;
  now?: () => Date;
  newId?: () => string;
  log?: (record: LogFields & { event: string }) => void;
}

const errorName = (error: unknown) =>
  (error instanceof Error ? error.name : 'Error').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80) ||
  'Error';

/** Solo números finitos: un recuento nunca arrastra texto de una edición. */
const cleanCounts = (counts: Record<string, unknown> | undefined) =>
  counts &&
  (Object.fromEntries(
    Object.entries(counts).filter(
      ([key, value]) =>
        /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(key) &&
        typeof value === 'number' &&
        Number.isFinite(value),
    ),
  ) as Record<string, number>);

export function orderSteps(steps: readonly EditorialTickStep[]): EditorialTickStep[] {
  const names = steps.map((s) => s.name);
  if (new Set(names).size !== names.length) throw new Error('Paso del tick repetido');
  for (const name of names) {
    if (!TICK_STEPS.includes(name)) throw new Error(`Paso del tick desconocido: ${String(name)}`);
  }
  return [...steps].sort((a, b) => TICK_STEPS.indexOf(a.name) - TICK_STEPS.indexOf(b.name));
}

async function acquireLock(
  store: EditorialStore,
  owner: string,
  at: Date,
  ttlMs: number,
): Promise<number | null> {
  const current = await store.get(TICK_LOCK.pk, TICK_LOCK.date);
  const held = current?.data as LockData | undefined;
  if (held && held.owner !== owner && Date.parse(held.expiresAt) > at.getTime()) return null;
  const version = (current?.version ?? 0) + 1;
  const data: LockData = {
    owner,
    acquiredAt: at.toISOString(),
    expiresAt: new Date(at.getTime() + ttlMs).toISOString(),
  };
  try {
    await store.transact([
      {
        type: 'put',
        item: { ...TICK_LOCK, version, data },
        expect: current ? (current.version ?? 0) : 'absent',
      },
    ]);
    return version;
  } catch (error) {
    // Otro tick lo tomó entre la lectura y la escritura.
    if (error instanceof EditorialConflictError) return null;
    throw error;
  }
}

export async function readTickConfig(store: EditorialStore): Promise<TickConfig | null> {
  return ((await store.get(TICK_CONFIG.pk, TICK_CONFIG.date))?.data as TickConfig) ?? null;
}

/**
 * Habilita o deshabilita el tick (paso 4 del orden de activación: solo después de verificar la
 * carga inicial). Exige el modelo editorial activo para habilitar. Sin `write`, solo informa.
 */
export async function setTickEnabled(
  store: EditorialStore,
  enabled: boolean,
  { reason, now = () => new Date(), write }: { reason: string; now?: () => Date; write: boolean },
): Promise<{ config: TickConfig; changed: boolean; written: boolean }> {
  const text = reason.trim().replace(/[\r\n]+/g, ' ');
  if (!text) throw new Error('Falta el motivo (--reason)');
  if (enabled && !(await store.get(EDITORIAL_MARKER.pk, EDITORIAL_MARKER.date))) {
    throw new Error(
      'El modelo editorial no está activo: completar y verificar la carga inicial antes de habilitar el tick',
    );
  }
  const current = await store.get(TICK_CONFIG.pk, TICK_CONFIG.date);
  const previous = current?.data as TickConfig | undefined;
  const config: TickConfig = { enabled, actor: 'mati', reason: text, at: now().toISOString() };
  const changed = (previous?.enabled ?? false) !== enabled;
  if (!changed || !write)
    return { config: previous && !changed ? previous : config, changed, written: false };
  const item: Item = {
    ...TICK_CONFIG,
    version: (current?.version ?? 0) + 1,
    data: {
      ...config,
      ...(previous && { previous: { enabled: previous.enabled, at: previous.at } }),
    },
  };
  await store.transact([
    { type: 'put', item, expect: current ? (current.version ?? 0) : 'absent' },
  ]);
  return { config, changed, written: true };
}

export async function tickStatus(store: EditorialStore, now: Date = new Date()) {
  const [marker, config, lock, last] = await Promise.all([
    store.get(EDITORIAL_MARKER.pk, EDITORIAL_MARKER.date),
    readTickConfig(store),
    store.get(TICK_LOCK.pk, TICK_LOCK.date),
    store.get(TICK_LAST.pk, TICK_LAST.date),
  ]);
  const lockData = lock?.data as LockData | undefined;
  return {
    editorialModel: Boolean(marker),
    enabled: config?.enabled ?? false,
    config,
    locked: Boolean(lockData && Date.parse(lockData.expiresAt) > now.getTime()),
    lastRun: (last?.data as TickReport | undefined) ?? null,
  };
}

export async function runEditorialTick({
  store,
  alerts,
  notifier,
  steps,
  budget,
  lockTtlMs,
  now = () => new Date(),
  newId = () => randomBytes(6).toString('base64url'),
  log = () => {},
}: TickDependencies): Promise<TickReport> {
  const ordered = orderSteps(steps);
  const startedAt = now();
  const tickId = `tick_${startedAt.toISOString().slice(0, 13)}_${newId()}`;
  const emit = (event: string, fields: LogFields = {}) => log({ ...fields, event, tickId });
  const finish = (status: TickStatus, extra: Partial<TickReport> = {}): TickReport => {
    const report: TickReport = {
      tickId,
      status,
      startedAt: startedAt.toISOString(),
      finishedAt: now().toISOString(),
      steps: [],
      ...extra,
    };
    emit('tick.finished', { status, steps: report.steps.length });
    return report;
  };

  // Guardas de solo lectura: con cualquiera de las dos sin cumplir, no se escribe nada.
  if (!(await store.get(EDITORIAL_MARKER.pk, EDITORIAL_MARKER.date))) return finish('inactive');
  if (!(await readTickConfig(store))?.enabled) return finish('disabled');

  const lockVersion = await acquireLock(store, tickId, startedAt, lockTtlMs);
  if (lockVersion === null) return finish('busy');

  const context: TickContext = {
    now: startedAt,
    tickId,
    budget,
    alerts,
    log: (event, fields) => emit(`step.${event}`, fields),
  };
  const reports: StepReport[] = [];
  let technicalFailure = false;

  for (const step of ordered) {
    const began = Date.now();
    const blocked = (step.requires ?? []).filter((name) => {
      const report = reports.find((r) => r.name === name);
      // Un paso salteado por su propia dependencia también bloquea a los que dependen de él.
      return (
        report?.status === 'failed' ||
        report?.status === 'not-run' ||
        (report?.status === 'skipped' && report.error?.startsWith('requires:') === true)
      );
    });
    if (blocked.length > 0) {
      reports.push({
        name: step.name,
        status: 'skipped',
        error: `requires:${blocked.join(',')}`,
        durationMs: 0,
      });
      emit('step.skipped', { step: step.name, requires: blocked.join(',') });
      continue;
    }
    if (!hasTimeFor(budget, TICK_STEP_MIN_MS, `tick step ${step.name}`)) {
      reports.push({ name: step.name, status: 'not-run', error: 'budget', durationMs: 0 });
      emit('step.not-run', { step: step.name });
      continue;
    }
    try {
      const result = await step.run(context);
      const counts = cleanCounts(result.counts);
      const report: StepReport = {
        name: step.name,
        status: result.status,
        ...(counts && { counts }),
        ...(result.more && { more: true }),
        durationMs: Date.now() - began,
      };
      reports.push(report);
      emit('step.finished', {
        step: step.name,
        status: result.status,
        durationMs: report.durationMs,
        ...counts,
      });
      await alerts
        .resolve(`job-failed#${step.name}`, 'el paso volvió a completarse')
        .catch((error: unknown) =>
          emit('alert.error', { step: step.name, error: errorName(error) }),
        );
    } catch (error) {
      const name = errorName(error);
      reports.push({
        name: step.name,
        status: 'failed',
        error: name,
        durationMs: Date.now() - began,
      });
      emit('step.failed', { step: step.name, error: name });
      if (error instanceof ReportedEditorialStepError) continue;
      await alerts
        .raise({
          kind: 'job-failed',
          key: `job-failed#${step.name}`,
          level: 'critical',
          summary: `Falló el paso ${step.name} del tick editorial (${name})`,
          detail: { step: step.name, error: name },
        })
        .catch((alertError: unknown) => {
          technicalFailure = true;
          emit('alert.error', { step: step.name, error: errorName(alertError) });
        });
    }
  }

  let notifications: FlushResult;
  try {
    notifications = await alerts.flush(notifier);
  } catch (error) {
    notifications = { status: 'failed', alerts: 0, error: errorName(error) };
  }
  emit('notifications', { status: notifications.status, alerts: notifications.alerts });

  const failed = reports.some((r) => r.status === 'failed') || notifications.status === 'failed';
  const report: TickReport = {
    tickId,
    status: failed ? 'failed' : 'completed',
    startedAt: startedAt.toISOString(),
    finishedAt: now().toISOString(),
    steps: reports,
    notifications,
    ...((technicalFailure || notifications.status === 'failed') && { technicalFailure: true }),
  };

  // Último resultado y liberación del candado en la misma escritura, solo si sigue siendo nuestro.
  const last = await store.get(TICK_LAST.pk, TICK_LAST.date);
  try {
    await store.transact([
      {
        type: 'put',
        item: { ...TICK_LAST, version: (last?.version ?? 0) + 1, data: report },
        expect: last ? (last.version ?? 0) : 'absent',
      },
      {
        type: 'put',
        item: {
          ...TICK_LOCK,
          version: lockVersion + 1,
          data: {
            owner: tickId,
            acquiredAt: startedAt.toISOString(),
            expiresAt: new Date(0).toISOString(),
          },
        },
        expect: lockVersion,
      },
    ]);
  } catch (error) {
    if (!(error instanceof EditorialConflictError)) throw error;
    emit('lock.lost');
  }
  emit('tick.finished', { status: report.status, steps: reports.length });
  return report;
}

/**
 * ¿Entra una operación de `ms` sin tocar la reserva del presupuesto? La reserva queda para los
 * avisos, el resultado y la liberación del candado.
 */
export function hasTimeFor(budget: TimeBudget, ms: number, description: string): boolean {
  try {
    budget.ensure(ms, description);
    return true;
  } catch (error) {
    if (error instanceof TimeBudgetExhaustedError) return false;
    throw error;
  }
}

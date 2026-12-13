/**
 * Pasos del tick editorial para efemérides (sesión 08): reverificación antes del cierre y
 * reservas de fechas P1 al entrar en la ventana de 30 días. Corren dentro del tick existente
 * (mismo candado, presupuesto y avisos); no hay un segundo proceso horario ni otro calendario.
 *
 * - Recopilar no es usar: ningún paso aprueba canciones ni cambia una edición asignada.
 * - Una efeméride que pierde validez libera sus reservas y avisa a Mati; si ya tiene canción, no
 *   se retira: se avisa si la fecha sigue cumpliendo las reglas sin la excepción.
 * - Un resultado automático nunca pisa una decisión manual: la reverificación escribe con la
 *   versión leída y, si Mati cambió algo en el medio, se descarta y se reintenta otro tick.
 * - Los avisos llevan fechas, ids y códigos; nunca títulos ni artistas.
 */
import {
  exceptionSupport,
  type Ephemeris,
  type EphemerisSource,
  type ExceptionProblem,
} from '../ephemeris/model.ts';
import type { EphemerisRepository } from '../ephemeris/repository.ts';
import { addDays, type IsoDate } from '../shared/dates.ts';
import { isPublicSomewhere } from '../tracks/publication.ts';
import { EDITORIAL_MARKER } from '../tracks/legacy-guard.ts';
import type { AlertInput } from './alerts.ts';
import { firstOpenDate } from './contingency.ts';
import { WINDOW_DAYS } from './editorial-steps.ts';
import { describeProblems, reservationProblems } from './ephemeris-use.ts';
import { EditorialError, type EditorialService } from './service.ts';
import type { EditorialStore } from './store.ts';
import { hasTimeFor, type EditorialTickStep, type TickContext } from './tick.ts';
import type { Day } from './types.ts';
import {
  lastScheduledClose,
  protectionStatus,
  readCloseConfig,
  zonedTimeToUtc,
  type CloseConfig,
} from './weekly-close.ts';

const DAY_MS = 86_400_000;
/** La reverificación se hace en los siete días previos a su plazo (política 1.2 §5). */
export const REVERIFY_LEAD_DAYS = 7;
/** Nunca más tarde que siete días antes de la fecha. */
export const REVERIFY_MIN_DAYS_BEFORE = 7;
/** Un proveedor caído se vuelve a consultar después de este tiempo. */
export const REVERIFY_RETRY_MS = 6 * 3_600_000;
/** Consultas por tick: el resto queda para el próximo. */
export const REVERIFY_MAX_PER_TICK = 10;
/** Tiempo reservado por consulta; el verificador recibe este plazo como tope. */
export const REVERIFY_CHECK_MS = 20_000;
/**
 * Tope de todo el paso por tick: con proveedores colgados, las consultas no pueden dejar sin
 * tiempo al cierre, la revalidación, la disponibilidad, la contingencia, el banco ni las reservas.
 */
export const REVERIFY_TOTAL_MS = 90_000;

export type RecheckOutcome = 'confirmed' | 'contradicted' | 'unavailable' | 'insufficient';

/**
 * Reverificación de una efeméride contra sus proveedores (hilo 2). Consulta fuera de toda
 * transacción y no escribe. `unavailable` = proveedor caído o sin tiempo: nunca invalida.
 */
/** Resultado de consultar las fuentes; las fuentes quedan como procedencia del chequeo. */
export interface RecheckResult {
  outcome: RecheckOutcome;
  detail?: string;
  sources?: EphemerisSource[];
}

export type EphemerisRecheck = (
  eph: Ephemeris,
  options: { deadline: number },
) => Promise<RecheckResult>;

/** Lo que el paso necesita del servicio de efemérides (hilo 1). */
export interface EphemerisChecks {
  recordCheck(
    id: string,
    check: RecheckResult,
    command: { actor: 'system'; requestId: string; expectedVersion: number; reason?: string },
  ): Promise<{ data: Ephemeris }>;
}

interface Deps {
  store: EditorialStore;
  service: EditorialService;
  repository: Pick<EphemerisRepository, 'get' | 'occurrences'>;
  publicationStart?: IsoDate;
  windowDays?: number;
}

const modelActive = async (store: EditorialStore) =>
  (await store.get(EDITORIAL_MARKER.pk, EDITORIAL_MARKER.date)) !== null;

const weekdayOf = (date: IsoDate) => new Date(`${date}T00:00:00Z`).getUTCDay();

/** Instante del cierre que protege la semana (lunes a domingo) de `date`. */
export function closeInstantFor(date: IsoDate, config: CloseConfig): Date {
  const monday = addDays(date, -((weekdayOf(date) + 6) % 7));
  const closeDay = addDays(monday, -((1 - config.weekday + 7) % 7 || 7));
  return zonedTimeToUtc(closeDay, config.time, config.timeZone);
}

/** Plazo de reverificación: antes del cierre de su semana y 7 días antes de que se vea. */
export function reverifyDeadline(date: IsoDate, config: CloseConfig): number {
  const visibleFrom = Date.parse(`${date}T00:00:00Z`) - 14 * 3_600_000;
  return Math.min(
    closeInstantFor(date, config).getTime(),
    visibleFrom - REVERIFY_MIN_DAYS_BEFORE * DAY_MS,
  );
}

interface Use {
  /** Fecha más próxima que la usa: fija el plazo. */
  first: IsoDate;
  reserved: IsoDate[];
  /** Fechas con canción; `exception`: la E-1/E-2 de esa fecha la nombra. */
  assigned: { date: IsoDate; exception?: 'E-1' | 'E-2' }[];
}

/** Efeméride → fechas no visibles del tramo que la reservan o la usan. */
async function usesOf(store: EditorialStore, from: IsoDate, to: IsoDate) {
  const uses = new Map<string, Use>();
  const use = (id: string, date: IsoDate) => {
    const found = uses.get(id) ?? { first: date, reserved: [], assigned: [] };
    if (date < found.first) found.first = date;
    uses.set(id, found);
    return found;
  };
  for (const item of await store.list('DAY', { from, to })) {
    const day = item.data as Day;
    if (!day.entryId) {
      for (const id of day.reservedFor ?? []) {
        const found = use(id, day.date);
        if (!found.reserved.includes(day.date)) found.reserved.push(day.date);
      }
      continue;
    }
    const kind = day.exception?.kind;
    const named = kind === 'E-1' || kind === 'E-2' ? day.exception?.ephemerisId : undefined;
    for (const id of new Set([day.ephemerisId, named])) {
      if (id === undefined) continue;
      use(id, day.date).assigned.push({
        date: day.date,
        ...(id === named && { exception: kind as 'E-1' | 'E-2' }),
      });
    }
  }
  return uses;
}

/**
 * Por qué la efeméride ya no respalda ese uso. Una reserva exige una P1 verificada que ocurra ese
 * día; una E-1/E-2 asignada, lo mismo que al guardarla; un uso sin excepción, que esté verificada.
 * Así una P1 que Mati baja a P2 deja de sostener su reserva aunque siga verificada.
 */
function useProblems(
  eph: Ephemeris | undefined,
  date: IsoDate,
  use: 'reserved' | 'assigned' | 'E-1' | 'E-2',
): ExceptionProblem[] {
  if (!eph) return ['not-verified'];
  if (use === 'reserved') return reservationProblems(eph, date);
  if (use === 'assigned') return eph.status === 'verified' ? [] : ['not-verified'];
  return exceptionSupport(eph, use, date).problems;
}

/** Texto de un aviso: el estado si dejó de estar verificada; si no, qué requisito perdió. */
const lostSupport = (eph: Ephemeris | undefined, problems: ExceptionProblem[]) =>
  eph?.status === 'verified'
    ? `ya no la respalda (${describeProblems(problems)})`
    : `quedó ${eph?.status ?? 'missing'}`;

const hourOf = (now: Date) =>
  now
    .toISOString()
    .slice(0, 13)
    .replace(/[^0-9]/g, '');

const isConflict = (error: unknown) =>
  error instanceof EditorialError &&
  ['VERSION_CONFLICT', 'NOT_FOUND', 'REQUEST_REUSED'].includes(error.code);

/**
 * Reverifica cada efeméride usada antes del cierre de su semana y nunca más tarde que siete días
 * antes de su fecha. Libera reservas de efemérides que dejaron de valer (también si Mati las
 * rechazó o reabrió) y avisa por las fechas con canción que dependían de ellas.
 */
export function createReverifyStep({
  store,
  service,
  repository,
  ephemerides,
  recheck,
  publicationStart = '2027-01-01',
  windowDays = WINDOW_DAYS,
  maxPerTick = REVERIFY_MAX_PER_TICK,
  clock = Date.now,
}: Deps & {
  ephemerides: EphemerisChecks;
  recheck: EphemerisRecheck;
  maxPerTick?: number;
  /** Reloj real de la invocación (plazos de consulta y tope del paso). */
  clock?: () => number;
}): EditorialTickStep {
  return {
    name: 'reverify',
    async run(ctx) {
      if (!(await modelActive(store))) return { status: 'skipped' };
      const started = clock();
      // Una consulta empieza solo si su plazo entero cabe en el tope del paso y en el presupuesto.
      const slotFits = () =>
        clock() + REVERIFY_CHECK_MS <= started + REVERIFY_TOTAL_MS &&
        hasTimeFor(ctx.budget, REVERIFY_CHECK_MS, 'reverificación de efeméride');
      const now = ctx.now.getTime();
      const from = firstOpenDate(ctx.now, publicationStart);
      const to = addDays(from, windowDays - 1);
      const config = await readCloseConfig(store);
      const uses = [...(await usesOf(store, from, to))].sort(
        ([a, x], [b, y]) => x.first.localeCompare(y.first) || a.localeCompare(b),
      );
      const counts = {
        used: uses.length,
        checked: 0,
        notDue: 0,
        fresh: 0,
        unavailable: 0,
        conflicts: 0,
        invalidated: 0,
        released: 0,
        deferred: 0,
      };
      const invalidated: AlertInput[] = [];
      const contradicted: AlertInput[] = [];
      const overdue: AlertInput[] = [];
      let more = false;

      for (const [id, use] of uses) {
        let eph = (await repository.get(id))?.ephemeris;
        const deadline = reverifyDeadline(use.first, config);
        const dueFrom = deadline - REVERIFY_LEAD_DAYS * DAY_MS;
        if (eph?.status === 'verified' && now >= dueFrom) {
          const last = eph.lastCheck;
          const lastAt = last ? Date.parse(last.at) : 0;
          const done = last !== undefined && last.outcome !== 'unavailable' && lastAt >= dueFrom;
          const waiting =
            last?.outcome === 'unavailable' &&
            lastAt >= dueFrom &&
            now - lastAt < REVERIFY_RETRY_MS;
          if (done) counts.fresh += 1;
          else if (!waiting && counts.checked < maxPerTick && slotFits()) {
            counts.checked += 1;
            const result: RecheckResult = await recheck(eph, {
              deadline: clock() + REVERIFY_CHECK_MS,
            }).catch(() => ({ outcome: 'unavailable', detail: 'error' }));
            try {
              eph = (
                await ephemerides.recordCheck(id, result, {
                  actor: 'system',
                  requestId: `rechk_${id}_${hourOf(ctx.now)}`,
                  expectedVersion: eph.revision,
                })
              ).data;
            } catch (error) {
              if (!isConflict(error)) throw error;
              // Mati u otra orden cambiaron el registro: su decisión gana; se mira otro tick.
              counts.conflicts += 1;
              more = true;
              continue;
            }
            if (result.outcome === 'unavailable') counts.unavailable += 1;
          } else {
            counts.deferred += 1;
            more = more || !waiting;
          }
          const stillDue =
            eph.status === 'verified' &&
            !(
              eph.lastCheck &&
              eph.lastCheck.outcome !== 'unavailable' &&
              Date.parse(eph.lastCheck.at) >= dueFrom
            );
          if (stillDue && now > deadline) {
            overdue.push({
              kind: 'ephemeris-reverify-overdue',
              key: `ephemeris-reverify-overdue#${id}`,
              level: 'decision',
              summary: `La efeméride ${id} (usada el ${use.first}) no se pudo reverificar a tiempo`,
              date: use.first,
              detail: { ephemerisId: id, lastOutcome: eph.lastCheck?.outcome ?? 'ninguno' },
            });
          }
        } else if (eph?.status === 'verified') {
          counts.notDue += 1;
        }

        if (eph?.status === 'verified' && eph.reviewReasons.includes('contradicted')) {
          // Decisión de Mati que una fuente contradice: no cambia sola; la revisa él.
          contradicted.push({
            kind: 'ephemeris-contradicted',
            key: `ephemeris-contradicted#${id}`,
            level: 'decision',
            summary: `Una fuente contradice la efeméride ${id}, verificada por Mati y usada el ${use.first}`,
            date: use.first,
            detail: { ephemerisId: id },
          });
        }
        // La validez se decide por uso: una efeméride verificada puede dejar de sostener una
        // reserva o una E-1/E-2 (por ejemplo, si Mati la baja de P1 a P2).
        const status = eph?.status ?? 'missing';
        const lostReserved = use.reserved.flatMap((date) => {
          const problems = useProblems(eph, date, 'reserved');
          return problems.length > 0 ? [{ date, problems }] : [];
        });
        const lostAssigned = use.assigned.flatMap(({ date, exception }) => {
          const problems = useProblems(eph, date, exception ?? 'assigned');
          return problems.length > 0 ? [{ date, problems }] : [];
        });
        if (lostReserved.length + lostAssigned.length > 0) counts.invalidated += 1;
        for (const { date, problems } of lostReserved) {
          const why = lostSupport(eph, problems);
          try {
            await service.releaseReservation(
              date,
              { expectedEphemerisId: id, cause: 'invalidated' },
              {
                actor: 'system',
                requestId: `ephrel_${date}_${id}_${hourOf(ctx.now)}`,
                reason: `la efeméride ${why}`.slice(0, 200),
              },
            );
            counts.released += 1;
            await ctx.alerts.raise({
              kind: 'reservation-released',
              key: `reservation-released#${date}#${id}`,
              level: 'operational',
              summary: `Se liberó la reserva del ${date}: la efeméride ${id} ${why}`,
              date,
              detail: { ephemerisId: id, status, problems: problems.join(',') },
            });
          } catch (error) {
            // Conflicto o la efeméride volvió a valer en la transacción: la decisión de Mati gana.
            if (!isConflict(error)) throw error;
            counts.conflicts += 1;
          }
        }
        for (const { date, problems } of lostAssigned) {
          const why = lostSupport(eph, problems);
          const check = await service.why(date, { withoutException: true });
          const holds = !('evaluation' in check) || check.evaluation.blocking.length === 0;
          invalidated.push({
            kind: 'ephemeris-invalidated',
            key: `ephemeris-invalidated#${date}#${id}`,
            level: 'decision',
            summary: holds
              ? `La efeméride ${id} del ${date} ${why}; la edición sigue cumpliendo las reglas sin ella`
              : `La efeméride ${id} del ${date} ${why}; sin la excepción la edición no cumple las reglas`,
            date,
            detail: { ephemerisId: id, status, holdsWithoutException: holds },
          });
        }
      }

      await ctx.alerts.sync('ephemeris-invalidated', invalidated);
      await ctx.alerts.sync('ephemeris-contradicted', contradicted);
      await ctx.alerts.sync('ephemeris-reverify-overdue', overdue);
      ctx.log('editorial.reverify', { from, to, ...counts });
      return { status: more ? 'partial' : 'ok', counts, ...(more && { more: true }) };
    },
  };
}

/**
 * Reserva las fechas de las P1 verificadas que entran en la ventana de 30 días. Solo fechas sin
 * canción, no fijadas, no protegidas y no visibles. Si la fecha ya tiene canción, no la toca: lo
 * deja como información para Mati. Una reserva que Mati liberó no vuelve a crearse sola (el
 * identificador de la orden es determinista y se reproduce).
 */
export function createReserveStep({
  store,
  service,
  repository,
  publicationStart = '2027-01-01',
  windowDays = WINDOW_DAYS,
}: Deps): EditorialTickStep {
  return {
    name: 'reserve',
    async run(ctx: TickContext) {
      if (!(await modelActive(store))) return { status: 'skipped' };
      const from = firstOpenDate(ctx.now, publicationStart);
      const to = addDays(from, windowDays - 1);
      const { config, protectedThrough } = await protectionStatus({ store, now: ctx.now });
      const scheduled = lastScheduledClose(ctx.now, config).week.to;
      const counts = {
        candidates: 0,
        reserved: 0,
        already: 0,
        taken: 0,
        protected: 0,
        conflicts: 0,
        /** Reservas que se crearon y después se liberaron: no se recrean solas (D3-8). */
        releasedBefore: 0,
      };
      const taken: AlertInput[] = [];
      for (const occurrence of await repository.occurrences(from, to)) {
        const { ephemeris: eph, date } = occurrence;
        if (reservationProblems(eph, date).length > 0) continue;
        counts.candidates += 1;
        const item = await store.get('DAY', date);
        const day = item?.data as Day | undefined;
        if (day?.entryId) {
          if (day.ephemerisId !== eph.id && day.exception?.ephemerisId !== eph.id) {
            counts.taken += 1;
            taken.push({
              kind: 'ephemeris-date-taken',
              key: `ephemeris-date-taken#${date}#${eph.id}`,
              level: 'operational',
              summary: `El ${date} tiene una efeméride P1 (${eph.id}) y ya tiene otra edición: no se cambia`,
              date,
              detail: { ephemerisId: eph.id, entryId: day.entryId },
            });
          } else counts.already += 1;
          continue;
        }
        if (day?.reservedFor?.includes(eph.id)) {
          counts.already += 1;
          continue;
        }
        if (
          isPublicSomewhere(date, ctx.now, publicationStart) ||
          date <= protectedThrough ||
          date <= scheduled
        ) {
          counts.protected += 1;
          continue;
        }
        try {
          const outcome = await service.reserveDate(
            date,
            eph.id,
            { expectedVersion: item?.version ?? 0 },
            {
              actor: 'system',
              requestId: `ephres_${date}_${eph.id}`,
              reason: 'efeméride P1 en la ventana de 30 días',
            },
          );
          // La fecha no está reservada para ella (se miró arriba): una orden ya hecha es una
          // reserva que se liberó después.
          if (outcome.replayed) counts.releasedBefore += 1;
          else counts.reserved += 1;
        } catch (error) {
          if (!(error instanceof EditorialError)) throw error;
          // Mismo identificador con otra versión del día: la reserva existió y se liberó.
          if (error.code === 'REQUEST_REUSED') counts.releasedBefore += 1;
          else counts.conflicts += 1;
        }
      }
      await ctx.alerts.sync('ephemeris-date-taken', taken);
      ctx.log('editorial.reserve', { from, to, ...counts });
      return { status: 'ok', counts };
    },
  };
}

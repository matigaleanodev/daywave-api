/**
 * Disponibilidad de los enlaces de reproducción de las fechas programadas.
 *
 * - Se comprueba 72 h y 24 h antes de que la fecha empiece a verse (00:00 en UTC+14).
 * - `unavailable` exige dos negativas (no existe o no se reproduce en el mercado) separadas al
 *   menos una hora. Un timeout, un 429 o un 5xx no concluyen nada y no cambian el estado.
 * - Un 429 deja un bloqueo hasta su `Retry-After` para las tandas que leen este estado. El
 *   bloqueo nunca se acorta y, dentro de una corrida, no se vuelve a llamar.
 * - Cada comprobación se reclama con versión: dos procesos no consultan la misma pista a la vez y
 *   una respuesta tardía (de un reclamo vencido o de un enlace que cambió) se descarta.
 *
 * El estado vive en el ítem `LINK` (dato propio sobre el enlace) y nunca llega a un modelo.
 * Este módulo no reemplaza canciones: eso es la contingencia, que solo actúa con `unavailable`.
 */
import { randomBytes } from 'node:crypto';
import { addDays, getEditorialDate, type IsoDate } from '../shared/dates.ts';
import { TimeBudgetExhaustedError, type TimeBudget } from '../shared/time-budget.ts';
import type { AvailabilityProbe, ProbeResult } from '../spotify/availability-probe.ts';
import { SpotifyRequestBudgetExhaustedError } from '../spotify/errors.ts';
import { EditorialConflictError, type EditorialStore, type Item } from './store.ts';
import { RULES_VERSION, type Day, type EditorialEvent, type Entry, type Link } from './types.ts';

export type AvailabilityStatus = 'ok' | 'unavailable' | 'unknown';
export type AvailabilityReason =
  | 'not-found'
  | 'not-playable'
  | 'rate-limited'
  | 'timeout'
  | 'network'
  | 'server-error'
  | 'auth'
  | 'invalid';

export interface Availability {
  /** Pista a la que se refiere: si el enlace cambia, este estado deja de valer. */
  trackId: string;
  status: AvailabilityStatus;
  /** Última comprobación concluyente (positiva o negativa). */
  checkedAt?: string;
  /** Negativas seguidas y el instante de la primera. */
  negatives: number;
  negativeSince?: string;
  /** Intentos no concluyentes desde la última comprobación concluyente. */
  attempts: number;
  /** Inicio del último intento, de cualquier resultado. */
  attemptedAt?: string;
  lastReason?: AvailabilityReason;
  /** Reclamo vigente: quién consulta ahora y desde cuándo. */
  inFlight?: { startedAt: string; token: string };
}

export type LinkWithAvailability = Link & { availability?: Availability };

export const HOUR_MS = 3_600_000;
export const CHECKPOINT_HOURS = [72, 24] as const;
/** Separación mínima entre las dos negativas que confirman la indisponibilidad. */
export const CONFIRMATION_GAP_MS = HOUR_MS;
/** Un intento sin conclusión se repite como mucho una vez por tick horario. */
export const RETRY_SPACING_MS = 50 * 60_000;
/** Un reclamo más viejo que esto se da por abandonado. */
export const CLAIM_LEASE_MS = 5 * 60_000;
/** Intentos sin conclusión a partir de los cuales se avisa si la fecha está cerca. */
export const UNKNOWN_ALERT_ATTEMPTS = 3;
export const DEFAULT_MAX_REQUESTS = 8;
export const SPOTIFY_BLOCK_KEY = { pk: 'JOB', date: 'SPOTIFY#block' } as const;

const MAX_UTC_OFFSET_MS = 14 * HOUR_MS;
const MAX_WRITE_ATTEMPTS = 4;

/** Instante en que la fecha empieza a verse en la zona más adelantada (UTC+14). */
export const visibleFrom = (date: IsoDate) => Date.parse(`${date}T00:00:00Z`) - MAX_UTC_OFFSET_MS;

/** Estado vigente del enlace: lo guardado solo vale para la pista que tiene hoy. */
export function availabilityOf(link: LinkWithAvailability | undefined): AvailabilityStatus {
  const availability = link?.availability;
  if (!link || !availability || availability.trackId !== link.trackId) return 'unknown';
  return availability.status;
}

export const isConfirmedUnavailable = (link: LinkWithAvailability | undefined) =>
  availabilityOf(link) === 'unavailable';

export async function readSpotifyBlock(store: EditorialStore): Promise<Date | null> {
  const item = await store.get(SPOTIFY_BLOCK_KEY.pk, SPOTIFY_BLOCK_KEY.date);
  const until = (item?.data as { until?: string } | undefined)?.until;
  return until ? new Date(until) : null;
}

/**
 * Extiende el bloqueo compartido hasta `until`, nunca lo acorta: un 429 tardío con una espera
 * menor no borra la de otro proceso. Devuelve el bloqueo vigente.
 */
export async function extendSpotifyBlock(store: EditorialStore, until: Date): Promise<Date> {
  for (let attempt = 0; ; attempt += 1) {
    const current = await store.get(SPOTIFY_BLOCK_KEY.pk, SPOTIFY_BLOCK_KEY.date);
    const previous = (current?.data as { until?: string } | undefined)?.until;
    if (previous && Date.parse(previous) >= until.getTime()) return new Date(previous);
    const version = current?.version ?? 0;
    try {
      await store.transact([
        {
          type: 'put',
          item: {
            ...SPOTIFY_BLOCK_KEY,
            version: version + 1,
            data: { until: until.toISOString(), updatedAt: new Date().toISOString() },
          },
          expect: current ? version : 'absent',
        },
      ]);
      return until;
    } catch (error) {
      if (!(error instanceof EditorialConflictError) || attempt >= MAX_WRITE_ATTEMPTS) throw error;
    }
  }
}

export type DueReason = 'checkpoint-72h' | 'checkpoint-24h' | 'confirmation' | 'retry';

export interface DueCheck {
  date: IsoDate;
  entryId: string;
  recordingId: string;
  trackId: string;
  reason: DueReason;
}

export interface MonitoredDate {
  date: IsoDate;
  entryId: string;
  recordingId: string;
  link?: LinkWithAvailability;
}

/** Por qué toca comprobar ahora, o `undefined` si no toca. Función pura. */
export function dueReason(
  date: IsoDate,
  link: LinkWithAvailability,
  now: number,
): DueReason | undefined {
  const start = visibleFrom(date);
  if (now >= start) return undefined;
  const reached = CHECKPOINT_HOURS.map((hours) => ({ hours, at: start - hours * HOUR_MS })).filter(
    (c) => c.at <= now,
  );
  if (reached.length === 0) return undefined;
  const latest = reached[reached.length - 1]!;
  const own = link.availability?.trackId === link.trackId ? link.availability : undefined;
  const attempted = own?.attemptedAt ? Date.parse(own.attemptedAt) : undefined;
  const inFlight = own?.inFlight && now - Date.parse(own.inFlight.startedAt) < CLAIM_LEASE_MS;
  if (inFlight) return undefined;
  const spaced = attempted === undefined || now - attempted >= RETRY_SPACING_MS;
  const checked = own?.checkedAt ? Date.parse(own.checkedAt) : undefined;
  if (
    own &&
    own.status !== 'unavailable' &&
    own.negatives > 0 &&
    own.negativeSince &&
    now - Date.parse(own.negativeSince) >= CONFIRMATION_GAP_MS
  ) {
    return spaced ? 'confirmation' : undefined;
  }
  if (checked === undefined || checked < latest.at) {
    if (attempted !== undefined && attempted >= latest.at) return spaced ? 'retry' : undefined;
    return latest.hours === 72 ? 'checkpoint-72h' : 'checkpoint-24h';
  }
  return undefined;
}

/** Aplica un resultado a la disponibilidad guardada. Función pura. */
export function applyResult(
  previous: Availability | undefined,
  trackId: string,
  result: ProbeResult,
  startedAt: string,
): Availability {
  const base: Availability =
    previous?.trackId === trackId
      ? { ...previous }
      : { trackId, status: 'unknown', negatives: 0, attempts: 0 };
  delete base.inFlight;
  base.attemptedAt = startedAt;
  if (result.kind === 'ok') {
    return {
      trackId,
      status: 'ok',
      checkedAt: startedAt,
      negatives: 0,
      attempts: 0,
      attemptedAt: startedAt,
    };
  }
  if (result.kind === 'negative') {
    const since = base.negatives > 0 && base.negativeSince ? base.negativeSince : startedAt;
    // Una negativa a menos de una hora de la primera no cuenta como segunda.
    const confirms = Date.parse(startedAt) - Date.parse(since) >= CONFIRMATION_GAP_MS;
    const negatives = base.negatives === 0 ? 1 : confirms ? base.negatives + 1 : base.negatives;
    return {
      ...base,
      status: negatives >= 2 ? 'unavailable' : base.status,
      checkedAt: startedAt,
      negatives,
      negativeSince: since,
      attempts: 0,
      lastReason: result.reason,
    };
  }
  return {
    ...base,
    attempts: base.attempts + 1,
    lastReason: result.kind === 'rate-limited' ? 'rate-limited' : result.reason,
  };
}

export interface AvailabilityIncident {
  kind: 'link-unavailable';
  key: string;
  level: 'operational' | 'decision';
  date: IsoDate;
  entryId: string;
  recordingId: string;
  status: AvailabilityStatus;
  attempts: number;
}

export interface CheckOutcome extends DueCheck {
  result: ProbeResult['kind'] | 'late' | 'skipped';
  status?: AvailabilityStatus;
}

export interface AvailabilityRun {
  checked: CheckOutcome[];
  /** Comprobaciones que tocaban y no se hicieron (bloqueo o presupuesto). */
  pending: DueCheck[];
  requests: number;
  blockedUntil?: string;
  incidents: AvailabilityIncident[];
}

const newToken = () => randomBytes(9).toString('base64url');

export function createAvailabilityService({
  store,
  probe,
  now = () => new Date(),
  maxRequests = DEFAULT_MAX_REQUESTS,
  newId = newToken,
}: {
  store: EditorialStore;
  probe: AvailabilityProbe;
  now?: () => Date;
  maxRequests?: number;
  newId?: () => string;
}) {
  const linkKey = (recordingId: string) => `spotify#${recordingId}`;

  /** Fechas asignadas que todavía no se ven y entran en la ventana de 72 h (con margen). */
  async function monitored(): Promise<MonitoredDate[]> {
    const at = now();
    const from = getEditorialDate(at);
    const to = addDays(from, 5);
    const days = (await store.list('DAY', { from, to })).map((i) => i.data as Day);
    const result: MonitoredDate[] = [];
    for (const day of days) {
      if (!day.entryId || visibleFrom(day.date) <= at.getTime()) continue;
      const entry = (await store.get('ENTRY', day.entryId))?.data as Entry | undefined;
      if (!entry) continue;
      const link = (await store.get('LINK', linkKey(entry.recordingId)))?.data as
        LinkWithAvailability | undefined;
      result.push({
        date: day.date,
        entryId: entry.id,
        recordingId: entry.recordingId,
        ...(link && { link }),
      });
    }
    return result;
  }

  async function due(): Promise<DueCheck[]> {
    const at = now().getTime();
    const seen = new Set<string>();
    const checks: DueCheck[] = [];
    for (const m of await monitored()) {
      if (!m.link || seen.has(m.recordingId)) continue;
      const reason = dueReason(m.date, m.link, at);
      if (!reason) continue;
      seen.add(m.recordingId);
      checks.push({
        date: m.date,
        entryId: m.entryId,
        recordingId: m.recordingId,
        trackId: m.link.trackId,
        reason,
      });
    }
    // Lo más cercano primero: con el presupuesto agotado, espera lo que tiene más margen.
    return checks.sort((a, b) => a.date.localeCompare(b.date));
  }

  /** Reclama la comprobación; `null` si otro proceso se adelantó o ya no toca. */
  async function claim(check: DueCheck) {
    const item = await store.get('LINK', linkKey(check.recordingId));
    const link = item?.data as LinkWithAvailability | undefined;
    if (!item || !link || link.trackId !== check.trackId) return null;
    if (!dueReason(check.date, link, now().getTime())) return null;
    const startedAt = now().toISOString();
    const token = newId();
    const own = link.availability?.trackId === link.trackId ? link.availability : undefined;
    const availability: Availability = {
      ...(own ?? { trackId: link.trackId, status: 'unknown', negatives: 0, attempts: 0 }),
      inFlight: { startedAt, token },
    };
    try {
      await store.transact([
        {
          type: 'put',
          item: { ...item, version: (item.version ?? 0) + 1, data: { ...link, availability } },
          expect: item.version ?? 0,
        },
      ]);
    } catch (error) {
      if (error instanceof EditorialConflictError) return null;
      throw error;
    }
    return { startedAt, token };
  }

  /** Devuelve el chequeo a pendientes cuando no se pudo solicitar el veredicto. */
  async function release(check: DueCheck, token: string): Promise<void> {
    const item = await store.get('LINK', linkKey(check.recordingId));
    const link = item?.data as LinkWithAvailability | undefined;
    if (!item || !link?.availability || link.availability.inFlight?.token !== token) return;
    const availability = { ...link.availability };
    delete availability.inFlight;
    try {
      await store.transact([
        {
          type: 'put',
          item: { ...item, version: (item.version ?? 0) + 1, data: { ...link, availability } },
          expect: item.version ?? 0,
        },
      ]);
    } catch (error) {
      if (!(error instanceof EditorialConflictError)) throw error;
      // Si otro proceso cambió el enlace, se respeta su escritura. El reclamo tiene vencimiento.
    }
  }

  /** Guarda el resultado si el reclamo sigue siendo el vigente; si no, es una respuesta tardía. */
  async function record(
    check: DueCheck,
    { startedAt, token }: { startedAt: string; token: string },
    result: ProbeResult,
  ): Promise<AvailabilityStatus | 'late'> {
    for (let attempt = 0; ; attempt += 1) {
      const item = await store.get('LINK', linkKey(check.recordingId));
      const link = item?.data as LinkWithAvailability | undefined;
      if (
        !item ||
        !link ||
        link.trackId !== check.trackId ||
        link.availability?.inFlight?.token !== token
      ) {
        return 'late';
      }
      const before = link.availability;
      const availability = applyResult(before, link.trackId, result, startedAt);
      const writes: Parameters<EditorialStore['transact']>[0] = [
        {
          type: 'put',
          item: { ...item, version: (item.version ?? 0) + 1, data: { ...link, availability } },
          expect: item.version ?? 0,
        },
      ];
      const changed =
        before?.status !== availability.status ||
        (result.kind === 'negative' && availability.negatives !== before?.negatives);
      if (changed) writes.push({ type: 'put', item: eventItem(check, before, availability) });
      if (availability.status === 'unavailable' && now().getTime() < visibleFrom(check.date)) {
        const guardKey = `rec#${check.recordingId}`;
        const guard = await store.get('GUARD', guardKey);
        const day = await store.get('DAY', check.date);
        const entry = await store.get('ENTRY', check.entryId);
        const projected = await store.get('TRACK', check.date);
        if (
          day &&
          (day.data as Day).entryId === check.entryId &&
          entry &&
          (entry.data as Entry).recordingId === check.recordingId &&
          projected?.workId &&
          projected.recordingId === check.recordingId &&
          projected.spotifyTrackId === link.trackId &&
          now().getTime() < visibleFrom(check.date)
        ) {
          // Las operaciones que cambian una proyección comparten este guardián.
          writes.push(
            { type: 'check', key: { pk: 'DAY', date: check.date }, expect: day.version ?? 0 },
            {
              type: 'check',
              key: { pk: 'ENTRY', date: check.entryId },
              expect: entry.version ?? 0,
            },
            {
              type: 'check',
              key: { pk: 'GUARD', date: guardKey },
              expect: guard ? (guard.version ?? 0) : 'absent',
            },
            { type: 'delete', key: { pk: 'TRACK', date: check.date } },
          );
        }
      }
      try {
        await store.transact(writes);
        return availability.status;
      } catch (error) {
        if (!(error instanceof EditorialConflictError) || attempt >= MAX_WRITE_ATTEMPTS) {
          throw error;
        }
      }
    }
  }

  function eventItem(check: DueCheck, before: Availability | undefined, after: Availability): Item {
    const at = now().toISOString();
    const event: EditorialEvent = {
      id: `evt_${newId()}`,
      at,
      actor: 'system',
      action: 'availability-checked',
      requestId: `avail_${newId()}`,
      date: check.date,
      entryId: check.entryId,
      // Solo veredictos propios: nada de lo que respondió el proveedor.
      ...(before && { before: { status: before.status, negatives: before.negatives } }),
      after: {
        status: after.status,
        negatives: after.negatives,
        ...(after.lastReason && { reason: after.lastReason }),
      },
      rulesVersion: RULES_VERSION,
    };
    return { pk: `EVENT#${at.slice(0, 4)}`, date: `${at}#${event.id}`, version: 1, data: event };
  }

  function incidentsOf(dates: MonitoredDate[]): AvailabilityIncident[] {
    const at = now().getTime();
    const incidents: AvailabilityIncident[] = [];
    for (const m of dates) {
      const status = availabilityOf(m.link);
      const attempts = m.link?.availability?.attempts ?? 0;
      const near = visibleFrom(m.date) - at <= 24 * HOUR_MS;
      if (status === 'unavailable') {
        incidents.push({
          kind: 'link-unavailable',
          key: `link-unavailable#${m.date}`,
          level: 'operational',
          date: m.date,
          entryId: m.entryId,
          recordingId: m.recordingId,
          status,
          attempts,
        });
      } else if (
        near &&
        (!m.link || (status === 'unknown' && attempts >= UNKNOWN_ALERT_ATTEMPTS))
      ) {
        // Sin enlace o sin poder comprobarlo a menos de un día: lo decide Mati.
        incidents.push({
          kind: 'link-unavailable',
          // Misma clave que la caída confirmada: es la misma incidencia de esa fecha, con otro nivel.
          key: `link-unavailable#${m.date}`,
          level: 'decision',
          date: m.date,
          entryId: m.entryId,
          recordingId: m.recordingId,
          status,
          attempts,
        });
      }
    }
    return incidents;
  }

  async function run({ budget }: { budget?: TimeBudget } = {}): Promise<AvailabilityRun> {
    const checks = await due();
    const checked: CheckOutcome[] = [];
    const pending: DueCheck[] = [];
    let requests = 0;
    let stopped = false;
    const beforeRequest = () => {
      if (requests >= maxRequests) throw new SpotifyRequestBudgetExhaustedError();
      requests += 1;
    };
    let blocked = await readSpotifyBlock(store);
    for (const check of checks) {
      if (blocked && blocked.getTime() > now().getTime()) {
        pending.push(check);
        continue;
      }
      if (stopped || requests >= maxRequests) {
        pending.push(check);
        continue;
      }
      const lease = await claim(check);
      if (!lease) {
        checked.push({ ...check, result: 'skipped' });
        continue;
      }
      let result: ProbeResult;
      try {
        result = await probe.check(check.trackId, { beforeRequest, ...(budget && { budget }) });
      } catch (error) {
        if (
          error instanceof SpotifyRequestBudgetExhaustedError ||
          error instanceof TimeBudgetExhaustedError
        ) {
          stopped = true;
          await release(check, lease.token);
          pending.push(check);
          continue;
        }
        result = { kind: 'inconclusive', reason: 'network' };
      }
      if (result.kind === 'rate-limited') {
        // Incluso un Retry-After cero corta la tanda. Otra tanda puede empezar al vencer la espera.
        stopped = true;
        const until = Math.min(8_640_000_000_000_000, now().getTime() + result.retryAfterMs);
        blocked = await extendSpotifyBlock(store, new Date(until));
      }
      const status = await record(check, lease, result);
      checked.push(
        status === 'late'
          ? { ...check, result: 'late' }
          : { ...check, result: result.kind, status },
      );
    }
    const blockedUntil = blocked && blocked.getTime() > now().getTime() ? blocked : undefined;
    return {
      checked,
      pending,
      requests,
      ...(blockedUntil && { blockedUntil: blockedUntil.toISOString() }),
      incidents: incidentsOf(await monitored()),
    };
  }

  return { monitored, due, run };
}

export type AvailabilityService = ReturnType<typeof createAvailabilityService>;

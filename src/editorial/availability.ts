/**
 * Disponibilidad de reproducción de las fechas programadas (política de cero persistencia).
 *
 * - Se comprueba 72 h y 24 h antes de que la fecha empiece a verse (00:00 en UTC+14).
 * - Cada comprobación resuelve la grabación bajo demanda con datos propios del catálogo y del
 *   `LINK` (`playbackQueryOf`); el ID que devuelve el resolvedor se descarta al terminar.
 * - `unavailable` exige dos negativas (no aparece o no se reproduce en el mercado) separadas al
 *   menos una hora. `ambiguous` (identificación dudosa) es un estado propio aparte: la decide Mati
 *   y nunca retira la edición. Las fallas técnicas (`timeout`, `rate-limited`, `auth`, `outage`)
 *   no concluyen nada y no cambian el estado.
 * - Un 429 deja un bloqueo hasta su `Retry-After` para las tandas que leen este estado. El
 *   bloqueo nunca se acorta y, dentro de una corrida, no se vuelve a llamar.
 * - Cada comprobación se reclama con versión: dos procesos no consultan la misma grabación a la
 *   vez y una respuesta tardía (de un reclamo vencido o de una identificación que cambió) se
 *   descarta.
 *
 * El estado vive en el ítem `LINK` y solo guarda veredictos propios: ningún dato de Spotify.
 * Este módulo no reemplaza canciones: eso es la contingencia, que solo actúa con `unavailable`.
 */
import { randomBytes } from 'node:crypto';
import type { CatalogRepository } from '../catalog/repository.ts';
import {
  isToleratedReason,
  verdictOf,
  type PlaybackQuery,
  type PlaybackResolver,
  type Resolution,
  type ResolutionVerdict,
  type ToleratedReason,
} from '../links/playback.ts';
import { addDays, getEditorialDate, type IsoDate } from '../shared/dates.ts';
import { TimeBudgetExhaustedError, type TimeBudget } from '../shared/time-budget.ts';
import { SpotifyRequestBudgetExhaustedError } from '../spotify/errors.ts';
import { loadSong } from './context.ts';
import { playbackQueryOf } from './playback-query.ts';
import { EditorialConflictError, type EditorialStore, type Item } from './store.ts';
import { RULES_VERSION, type Day, type EditorialEvent, type Entry, type Link } from './types.ts';

/** Estado concluyente para quien decide publicar: `ambiguous` no es una indisponibilidad. */
export type AvailabilityStatus = 'ok' | 'unavailable' | 'unknown';
/** Estado propio guardado. */
export type AvailabilityVerdict = 'ok' | 'unavailable' | 'ambiguous' | 'unknown';
/** Motivo propio del último intento; nunca un texto ni un código del proveedor. */
export type AvailabilityReason =
  'not-found' | 'not-playable' | 'ambiguous' | 'timeout' | 'rate-limited' | 'auth' | 'outage';

export interface Availability {
  /** Grabación propia a la que se refiere. */
  recordingId: string;
  /** Identificación propia vigente al comprobar; si cambia, este estado deja de valer. */
  identification?: Link['identification'];
  /** Objeciones aceptadas vigentes al comprobar (ordenadas); si cambian, deja de valer. */
  tolerate: ToleratedReason[];
  status: AvailabilityVerdict;
  /** Última comprobación concluyente (disponible, negativa o ambigua). */
  checkedAt?: string;
  /** Negativas seguidas y el instante de la primera. */
  negatives: number;
  negativeSince?: string;
  /** Fallas técnicas desde la última comprobación concluyente. */
  attempts: number;
  /** Inicio del último intento, de cualquier resultado. */
  attemptedAt?: string;
  lastReason?: AvailabilityReason;
  /** Reclamo vigente: quién consulta ahora y desde cuándo. */
  inFlight?: { startedAt: string; token: string };
}

/**
 * `LINK` con su disponibilidad. Los ítems legados pueden traer campos del proveedor (`trackId`,
 * `url`, una disponibilidad atada a una pista): se ignoran y nunca se copian a nada nuevo.
 */
export type LinkWithAvailability = Link & { availability?: Availability };

/** Lo que identifica al estado: la grabación y su identificación propia. */
export interface AvailabilitySubject {
  recordingId: string;
  identification?: Link['identification'];
  tolerate: ToleratedReason[];
}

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
/** Caídas o timeouts seguidos que justifican un aviso operativo. */
export const REPEATED_FAILURE_ATTEMPTS = 3;
/**
 * Tope de solicitudes de una resolución: token, hasta cinco ISRC y dos búsquedas por título e
 * intérprete. Una resolución solo empieza si entra completa en el presupuesto.
 */
export const REQUESTS_PER_RESOLUTION = 8;
/** Tope explícito de solicitudes por tick para los controles de 72 y 24 h (cinco canciones). */
export const DEFAULT_MAX_REQUESTS = 5 * REQUESTS_PER_RESOLUTION;
/** Tiempo que se exige libre antes de cada solicitud. */
export const REQUEST_TIME_MS = 10_000;
/** Espera de un 429 sin `Retry-After`. */
export const DEFAULT_RETRY_AFTER_MS = 60_000;
export const SPOTIFY_BLOCK_KEY = { pk: 'JOB', date: 'SPOTIFY#block' } as const;

const MAX_UTC_OFFSET_MS = 14 * HOUR_MS;
const MAX_WRITE_ATTEMPTS = 4;
const MAX_DATE_MS = 8_640_000_000_000_000;

/** Instante en que la fecha empieza a verse en la zona más adelantada (UTC+14). */
export const visibleFrom = (date: IsoDate) => Date.parse(`${date}T00:00:00Z`) - MAX_UTC_OFFSET_MS;

export const linkKey = (recordingId: string) => `spotify#${recordingId}`;

/** Identidad del estado a partir del enlace propio (sin ningún campo del proveedor). */
export function subjectOf(
  recordingId: string,
  link: Pick<Link, 'identification' | 'tolerate'>,
): AvailabilitySubject {
  const subject: AvailabilitySubject = {
    recordingId,
    tolerate: [...new Set((link.tolerate ?? []).filter(isToleratedReason))].sort(),
  };
  if (link.identification) subject.identification = link.identification;
  return subject;
}

const sameSubject = (a: AvailabilitySubject, b: AvailabilitySubject) =>
  a.recordingId === b.recordingId &&
  (a.identification ?? null) === (b.identification ?? null) &&
  a.tolerate.join(',') === b.tolerate.join(',');

/**
 * Estado guardado que todavía vale para el enlace: misma identificación y mismas objeciones
 * aceptadas (y la misma grabación, si se indica). Un estado legado (atado a una pista) no vale.
 */
export function ownAvailability(
  link: LinkWithAvailability | undefined,
  recordingId?: string,
): Availability | undefined {
  const availability = link?.availability;
  if (!link || !availability || typeof availability.recordingId !== 'string') return undefined;
  if (!Array.isArray(availability.tolerate)) return undefined;
  const expected = subjectOf(recordingId ?? availability.recordingId, link);
  return sameSubject(availability, expected) ? availability : undefined;
}

/** Veredicto propio vigente, con `ambiguous` aparte. */
export function availabilityVerdictOf(
  link: LinkWithAvailability | undefined,
  recordingId?: string,
): AvailabilityVerdict {
  return ownAvailability(link, recordingId)?.status ?? 'unknown';
}

/**
 * Estado vigente para publicar: solo `unavailable` confirmado retira o reemplaza. Un resultado
 * ambiguo no concluye nada sobre la disponibilidad y se informa como `unknown`.
 */
export function availabilityOf(
  link: LinkWithAvailability | undefined,
  recordingId?: string,
): AvailabilityStatus {
  const verdict = availabilityVerdictOf(link, recordingId);
  return verdict === 'ambiguous' ? 'unknown' : verdict;
}

export const isConfirmedUnavailable = (
  link: LinkWithAvailability | undefined,
  recordingId?: string,
) => availabilityOf(link, recordingId) === 'unavailable';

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

/** Fin del bloqueo por un 429: el `Retry-After` íntegro, o la espera por defecto. */
export const blockUntil = (now: number, retryAfterMs: number | undefined) =>
  new Date(Math.min(MAX_DATE_MS, now + (retryAfterMs ?? DEFAULT_RETRY_AFTER_MS)));

/** Presupuestos que cortan una tanda sin concluir nada. */
export const isBudgetError = (error: unknown) =>
  error instanceof SpotifyRequestBudgetExhaustedError || error instanceof TimeBudgetExhaustedError;

/**
 * Consulta de reproducción de una grabación con datos propios (catálogo y `LINK`), o `null` si
 * el catálogo ya no tiene la obra o la grabación.
 */
export async function playbackQueryFor(
  catalog: Pick<CatalogRepository, 'getWork' | 'getArtist'>,
  workId: string,
  recordingId: string,
  link: Pick<Link, 'tolerate'> | undefined,
): Promise<PlaybackQuery | null> {
  const work = await catalog.getWork(workId);
  if (!work || work.mergedInto) return null;
  const song = await loadSong(catalog as CatalogRepository, work, recordingId);
  return song ? playbackQueryOf(song, link) : null;
}

export type DueReason = 'checkpoint-72h' | 'checkpoint-24h' | 'confirmation' | 'retry';

export interface DueCheck {
  date: IsoDate;
  entryId: string;
  workId: string;
  recordingId: string;
  /** Identidad del estado al decidir la comprobación. */
  subject: AvailabilitySubject;
  reason: DueReason;
}

export interface MonitoredDate {
  date: IsoDate;
  entryId: string;
  workId: string;
  recordingId: string;
  link?: LinkWithAvailability;
}

/** Por qué toca comprobar ahora, o `undefined` si no toca. Función pura. */
export function dueReason(
  date: IsoDate,
  link: LinkWithAvailability,
  now: number,
  recordingId?: string,
): DueReason | undefined {
  const start = visibleFrom(date);
  if (now >= start) return undefined;
  const reached = CHECKPOINT_HOURS.map((hours) => ({ hours, at: start - hours * HOUR_MS })).filter(
    (c) => c.at <= now,
  );
  if (reached.length === 0) return undefined;
  const latest = reached[reached.length - 1]!;
  const own = ownAvailability(link, recordingId);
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

/** Estado vacío para la identidad dada. */
const fresh = (subject: AvailabilitySubject): Availability => ({
  ...subject,
  tolerate: [...subject.tolerate],
  status: 'unknown',
  negatives: 0,
  attempts: 0,
});

/** Copia de un estado propio con solo sus campos conocidos (descarta cualquier otro). */
const copyOf = (own: Availability, subject: AvailabilitySubject): Availability => ({
  ...fresh(subject),
  status: own.status,
  negatives: own.negatives,
  attempts: own.attempts,
  ...(own.checkedAt && { checkedAt: own.checkedAt }),
  ...(own.negativeSince && { negativeSince: own.negativeSince }),
  ...(own.attemptedAt && { attemptedAt: own.attemptedAt }),
  ...(own.lastReason && { lastReason: own.lastReason }),
  ...(own.inFlight && { inFlight: own.inFlight }),
});

/**
 * Aplica una resolución al estado guardado. Función pura. Lo único que toma de la resolución es
 * su tipo y su motivo propio: nunca el ID de la pista.
 */
export function applyResult(
  previous: Availability | undefined,
  subject: AvailabilitySubject,
  resolution: Resolution,
  startedAt: string,
): Availability {
  const own = previous && sameSubject(previous, subject) ? previous : undefined;
  const base = own ? copyOf(own, subject) : fresh(subject);
  delete base.inFlight;
  base.attemptedAt = startedAt;
  if (resolution.kind === 'available') {
    return { ...fresh(subject), status: 'ok', checkedAt: startedAt, attemptedAt: startedAt };
  }
  if (resolution.kind === 'ambiguous') {
    // Identificación dudosa: concluye la comprobación, pero no cuenta como negativa.
    return {
      ...fresh(subject),
      status: 'ambiguous',
      checkedAt: startedAt,
      attemptedAt: startedAt,
      lastReason: 'ambiguous',
    };
  }
  if (resolution.kind === 'unavailable') {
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
      lastReason: resolution.reason,
    };
  }
  return { ...base, attempts: base.attempts + 1, lastReason: resolution.error };
}

export type AvailabilityIncidentKind = 'link-unavailable' | 'link-ambiguous' | 'link-check-failed';

export interface AvailabilityIncident {
  kind: AvailabilityIncidentKind;
  key: string;
  level: 'operational' | 'decision';
  date?: IsoDate;
  entryId?: string;
  recordingId?: string;
  status?: AvailabilityVerdict;
  attempts: number;
  reason?: AvailabilityReason;
  /** `link-check-failed`: fechas afectadas. */
  dates?: number;
}

export interface CheckOutcome extends DueCheck {
  result: ResolutionVerdict | 'late' | 'skipped' | 'no-data';
  status?: AvailabilityVerdict;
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
  catalog,
  resolver,
  now = () => new Date(),
  maxRequests = DEFAULT_MAX_REQUESTS,
  newId = newToken,
}: {
  store: EditorialStore;
  catalog: Pick<CatalogRepository, 'getWork' | 'getArtist'>;
  resolver: PlaybackResolver;
  now?: () => Date;
  maxRequests?: number;
  newId?: () => string;
}) {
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
        workId: entry.workId,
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
      const reason = dueReason(m.date, m.link, at, m.recordingId);
      if (!reason) continue;
      seen.add(m.recordingId);
      checks.push({
        date: m.date,
        entryId: m.entryId,
        workId: m.workId,
        recordingId: m.recordingId,
        subject: subjectOf(m.recordingId, m.link),
        reason,
      });
    }
    // Lo más cercano primero: con el presupuesto agotado, espera lo que tiene más margen.
    return checks.sort((a, b) => a.date.localeCompare(b.date));
  }

  /** El enlace sigue siendo el mismo que decidió la comprobación. */
  const current = (link: LinkWithAvailability | undefined, check: DueCheck) =>
    link !== undefined && sameSubject(subjectOf(check.recordingId, link), check.subject);

  const put = (item: Item, data: LinkWithAvailability) => ({
    type: 'put' as const,
    item: { ...item, version: (item.version ?? 0) + 1, data },
    expect: item.version ?? 0,
  });

  /** Reclama la comprobación; `null` si otro proceso se adelantó o ya no toca. */
  async function claim(check: DueCheck) {
    const item = await store.get('LINK', linkKey(check.recordingId));
    const link = item?.data as LinkWithAvailability | undefined;
    if (!item || !link || !current(link, check)) return null;
    if (!dueReason(check.date, link, now().getTime(), check.recordingId)) return null;
    const startedAt = now().toISOString();
    const token = newId();
    const own = ownAvailability(link, check.recordingId);
    const availability: Availability = {
      ...(own ? copyOf(own, check.subject) : fresh(check.subject)),
      inFlight: { startedAt, token },
    };
    try {
      await store.transact([put(item, { ...link, availability })]);
    } catch (error) {
      if (error instanceof EditorialConflictError) return null;
      throw error;
    }
    return { startedAt, token };
  }

  /** Devuelve el chequeo a pendientes cuando no se pudo pedir el veredicto. */
  async function release(check: DueCheck, token: string): Promise<void> {
    const item = await store.get('LINK', linkKey(check.recordingId));
    const link = item?.data as LinkWithAvailability | undefined;
    if (!item || !link?.availability || link.availability.inFlight?.token !== token) return;
    const availability = { ...link.availability };
    delete availability.inFlight;
    try {
      await store.transact([put(item, { ...link, availability })]);
    } catch (error) {
      if (!(error instanceof EditorialConflictError)) throw error;
      // Si otro proceso cambió el enlace, se respeta su escritura. El reclamo tiene vencimiento.
    }
  }

  /** Guarda el veredicto si el reclamo sigue siendo el vigente; si no, es una respuesta tardía. */
  async function record(
    check: DueCheck,
    { startedAt, token }: { startedAt: string; token: string },
    resolution: Resolution,
  ): Promise<AvailabilityVerdict | 'late'> {
    for (let attempt = 0; ; attempt += 1) {
      const item = await store.get('LINK', linkKey(check.recordingId));
      const link = item?.data as LinkWithAvailability | undefined;
      if (!item || !link || !current(link, check) || link.availability?.inFlight?.token !== token) {
        return 'late';
      }
      const before = ownAvailability(link, check.recordingId);
      const availability = applyResult(before, check.subject, resolution, startedAt);
      const writes: Parameters<EditorialStore['transact']>[0] = [
        put(item, { ...link, availability }),
      ];
      const changed =
        before?.status !== availability.status ||
        (resolution.kind === 'unavailable' && availability.negatives !== before?.negatives);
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
    const failures = new Map<'auth' | 'outage', { dates: number; attempts: number }>();
    for (const m of dates) {
      const own = ownAvailability(m.link, m.recordingId);
      const status = own?.status ?? 'unknown';
      const attempts = own?.attempts ?? 0;
      const near = visibleFrom(m.date) - at <= 24 * HOUR_MS;
      const scope = { date: m.date, entryId: m.entryId, recordingId: m.recordingId, status };
      if (status === 'unavailable') {
        incidents.push({
          kind: 'link-unavailable',
          key: `link-unavailable#${m.date}`,
          level: 'operational',
          ...scope,
          attempts,
        });
      } else if (status === 'ambiguous') {
        // La identificación no es concluyente: no se retira ni se reemplaza; decide Mati.
        incidents.push({
          kind: 'link-ambiguous',
          key: `link-ambiguous#${m.date}`,
          level: 'decision',
          ...scope,
          attempts,
          reason: 'ambiguous',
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
          ...scope,
          attempts,
        });
      }
      // Credenciales rechazadas: enseguida. Caídas o timeouts: cuando se repiten.
      const failure =
        own && attempts > 0 && own.lastReason === 'auth'
          ? 'auth'
          : own &&
              attempts >= REPEATED_FAILURE_ATTEMPTS &&
              (own.lastReason === 'outage' || own.lastReason === 'timeout')
            ? 'outage'
            : undefined;
      if (failure) {
        const tally = failures.get(failure) ?? { dates: 0, attempts: 0 };
        failures.set(failure, {
          dates: tally.dates + 1,
          attempts: Math.max(tally.attempts, attempts),
        });
      }
    }
    for (const [reason, tally] of failures) {
      incidents.push({
        kind: 'link-check-failed',
        key: `link-check-failed#${reason}`,
        level: 'operational',
        attempts: tally.attempts,
        reason,
        dates: tally.dates,
      });
    }
    return incidents;
  }

  async function run({ budget }: { budget?: TimeBudget } = {}): Promise<AvailabilityRun> {
    const checks = await due();
    const checked: CheckOutcome[] = [];
    const pending: DueCheck[] = [];
    const headroom = Math.min(REQUESTS_PER_RESOLUTION, maxRequests);
    let requests = 0;
    let stopped = false;
    const beforeRequest = () => {
      budget?.ensure(REQUEST_TIME_MS, 'Spotify playback request');
      if (requests >= maxRequests) throw new SpotifyRequestBudgetExhaustedError();
      requests += 1;
    };
    let blocked = await readSpotifyBlock(store);
    for (const check of checks) {
      if (
        (blocked && blocked.getTime() > now().getTime()) ||
        stopped ||
        maxRequests - requests < headroom
      ) {
        pending.push(check);
        continue;
      }
      const link = (await store.get('LINK', linkKey(check.recordingId)))?.data as
        LinkWithAvailability | undefined;
      const query = await playbackQueryFor(catalog, check.workId, check.recordingId, link);
      if (!query) {
        // Sin datos propios para armar la consulta: no hay nada que preguntar.
        checked.push({ ...check, result: 'no-data' });
        continue;
      }
      const lease = await claim(check);
      if (!lease) {
        checked.push({ ...check, result: 'skipped' });
        continue;
      }
      let resolution: Resolution;
      try {
        resolution = await resolver.resolve(query, { beforeRequest });
      } catch (error) {
        if (isBudgetError(error)) {
          stopped = true;
          await release(check, lease.token);
          pending.push(check);
          continue;
        }
        resolution = { kind: 'error', error: 'outage' };
      }
      if (resolution.kind === 'error' && resolution.error === 'rate-limited') {
        // Incluso un Retry-After cero corta la tanda. Otra tanda puede empezar al vencer la espera.
        stopped = true;
        blocked = await extendSpotifyBlock(
          store,
          blockUntil(now().getTime(), resolution.retryAfterMs),
        );
      }
      const status = await record(check, lease, resolution);
      checked.push(
        status === 'late'
          ? { ...check, result: 'late' }
          : { ...check, result: verdictOf(resolution), status },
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

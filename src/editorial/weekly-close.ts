/**
 * Cierre editorial semanal. La protección se deriva del reloj, del horario de `CONFIG` y de los
 * cierres registrados y el último cierre efectivo preservado al cambiar la configuración. Cada cierre
 * protege del lunes al domingo siguientes y la protección solo avanza en el instante del cierre.
 */
import { randomBytes } from 'node:crypto';
import { addDays, getLocalDate, isValidTimeZone, type IsoDate } from '../shared/dates.ts';
import { isPublicSomewhere, PUBLICATION_START_DATE } from '../tracks/publication.ts';
import { EditorialConflictError, type EditorialStore } from './store.ts';
import { RULES_VERSION, type EditorialEvent } from './types.ts';
import { UnitOfWork } from './unit-of-work.ts';

export interface CloseConfig {
  /** 0 = domingo … 6 = sábado. */
  weekday: number;
  /** HH:MM en `timeZone`. */
  time: string;
  timeZone: string;
}

export const DEFAULT_CLOSE_CONFIG: CloseConfig = Object.freeze({
  weekday: 6,
  time: '20:00',
  timeZone: 'America/Argentina/Buenos_Aires',
});

export const CLOSE_CONFIG_KEY = { pk: 'CONFIG', date: 'editorial' } as const;
const JOB = 'JOB';
const CLOSE_PREFIX = 'CLOSE#';

export interface ProtectedWeek {
  from: IsoDate;
  to: IsoDate;
}

export interface ScheduledClose {
  at: Date;
  week: ProtectedWeek;
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseCloseConfig(raw: unknown): CloseConfig {
  if (raw === undefined || raw === null) return { ...DEFAULT_CLOSE_CONFIG };
  const value = raw as Partial<CloseConfig>;
  if (
    !Number.isInteger(value.weekday) ||
    (value.weekday as number) < 0 ||
    (value.weekday as number) > 6
  ) {
    throw new RangeError('El día del cierre va de 0 (domingo) a 6 (sábado)');
  }
  if (typeof value.time !== 'string' || !TIME.test(value.time)) {
    throw new RangeError('La hora del cierre tiene formato HH:MM');
  }
  if (typeof value.timeZone !== 'string' || !isValidTimeZone(value.timeZone)) {
    throw new RangeError('La zona del cierre no es una zona IANA válida');
  }
  const config = { weekday: value.weekday as number, time: value.time, timeZone: value.timeZone };
  if (!closesBeforeVisibility(config)) {
    throw new RangeError(
      'El cierre tiene que ocurrir al menos dos horas antes de que el lunes empiece a verse (domingo 10:00 UTC)',
    );
  }
  return config;
}

/** Margen entre el cierre y el primer instante visible del lunes: deja correr al menos un tick. */
const CLOSE_LEAD_MS = 2 * 3_600_000;
/** Semanas de referencia en invierno y verano de ambos hemisferios. */
const REFERENCE_MONDAYS: readonly IsoDate[] = ['2027-01-11', '2027-07-12'];

/**
 * Un cierre que llega después de que el lunes empezó a verse en UTC+14 nunca protegería esa
 * semana. Se comprueba con el desplazamiento de invierno y de verano de la zona.
 */
function closesBeforeVisibility(config: CloseConfig): boolean {
  return REFERENCE_MONDAYS.every((monday) => {
    const back = (weekdayOf(monday) - config.weekday + 7) % 7 || 7;
    const closeDay = addDays(monday, -back);
    const at = zonedTimeToUtc(closeDay, config.time, config.timeZone).getTime();
    return at <= Date.parse(`${monday}T00:00:00Z`) - 14 * 3_600_000 - CLOSE_LEAD_MS;
  });
}

const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

/** Desplazamiento de `timeZone` respecto de UTC en el instante `ms`, en milisegundos. */
function offsetAt(ms: number, timeZone: string): number {
  let formatter = offsetFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    offsetFormatters.set(timeZone, formatter);
  }
  const p = Object.fromEntries(formatter.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const local = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
  );
  return local - Math.floor(ms / 1000) * 1000;
}

/**
 * Instante UTC de una hora local. Si la hora se repite (fin del horario de verano) toma la
 * primera; si no existe (salto hacia adelante) toma el instante posterior al salto.
 */
export function zonedTimeToUtc(date: IsoDate, time: string, timeZone: string): Date {
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  const wall = Date.parse(`${date}T00:00:00Z`) + (hour * 60 + minute) * 60_000;
  // Un cambio de horario por día como mucho: los desplazamientos de la víspera y del día
  // siguiente son los dos posibles.
  const candidates = [-86_400_000, 86_400_000].map((d) => wall - offsetAt(wall + d, timeZone));
  const exact = candidates.filter((c) => c + offsetAt(c, timeZone) === wall);
  return new Date(exact.length > 0 ? Math.min(...exact) : Math.max(...candidates));
}

const weekdayOf = (date: IsoDate) => new Date(`${date}T00:00:00Z`).getUTCDay();

/** Lunes estrictamente posterior a `date`. */
const nextMonday = (date: IsoDate) => addDays(date, (8 - weekdayOf(date)) % 7 || 7);

export const weekAfter = (closeLocalDate: IsoDate): ProtectedWeek => {
  const from = nextMonday(closeLocalDate);
  return { from, to: addDays(from, 6) };
};

/** Último cierre del horario configurado que ya ocurrió en `now`. */
export function lastScheduledClose(now: Date, config: CloseConfig): ScheduledClose {
  const today = getLocalDate(now, config.timeZone);
  let day = addDays(today, -((weekdayOf(today) - config.weekday + 7) % 7));
  let at = zonedTimeToUtc(day, config.time, config.timeZone);
  if (at.getTime() > now.getTime()) {
    day = addDays(day, -7);
    at = zonedTimeToUtc(day, config.time, config.timeZone);
  }
  return { at, week: weekAfter(day) };
}

/**
 * Último domingo protegido: el del último cierre por reloj o el del último cierre registrado,
 * el mayor. Un cambio de horario nunca quita protección ya dada.
 */
export function protectedThrough(
  now: Date,
  config: CloseConfig,
  recordedWeekStarts: readonly IsoDate[] = [],
): IsoDate {
  const clock = lastScheduledClose(now, config).week.to;
  const recorded = recordedWeekStarts.map((from) => addDays(from, 6));
  return [clock, ...recorded].sort().at(-1) as IsoDate;
}

export type DateProtection = 'visible' | 'protected' | 'provisional';

export function dateProtection(
  date: IsoDate,
  through: IsoDate,
  now: Date,
  publicationStart: IsoDate = PUBLICATION_START_DATE,
): DateProtection {
  if (isPublicSomewhere(date, now, publicationStart)) return 'visible';
  return date <= through ? 'protected' : 'provisional';
}

export const closeRecordKey = (week: ProtectedWeek) => `${CLOSE_PREFIX}${week.from}`;

export async function readCloseConfig(store: EditorialStore): Promise<CloseConfig> {
  const item = await store.get(CLOSE_CONFIG_KEY.pk, CLOSE_CONFIG_KEY.date);
  return parseCloseConfig((item?.data as { close?: unknown } | undefined)?.close);
}

/** Lunes de las semanas con cierre registrado, en orden. */
export async function recordedCloses(store: EditorialStore): Promise<IsoDate[]> {
  const items = await store.list(JOB, { from: CLOSE_PREFIX, to: `${CLOSE_PREFIX}~` });
  return items.map((i) => i.date.slice(CLOSE_PREFIX.length)).sort();
}

export interface ProtectionStatus {
  protectedThrough: IsoDate;
  config: CloseConfig;
  lastClose: { week: ProtectedWeek; at: string; recorded: boolean };
}

export async function protectionStatus({
  store,
  now,
}: {
  store: EditorialStore;
  now: Date;
}): Promise<ProtectionStatus> {
  const item = await store.get(CLOSE_CONFIG_KEY.pk, CLOSE_CONFIG_KEY.date);
  const data = item?.data as
    { close?: unknown; effectiveClose?: { week: ProtectedWeek; at: string } } | undefined;
  const config = parseCloseConfig(data?.close);
  const recorded = await recordedCloses(store);
  const close = effectiveClose(now, config, data?.effectiveClose);
  return {
    protectedThrough: [close.week.to, ...recorded.map((from) => addDays(from, 6))].sort().at(-1)!,
    config,
    lastClose: {
      week: close.week,
      at: close.at.toISOString(),
      recorded: recorded.includes(close.week.from),
    },
  };
}

function effectiveClose(
  now: Date,
  config: CloseConfig,
  preserved?: { week: ProtectedWeek; at: string },
): ScheduledClose {
  const scheduled = lastScheduledClose(now, config);
  return preserved && preserved.week.to >= scheduled.week.to
    ? { week: preserved.week, at: new Date(preserved.at) }
    : scheduled;
}

const newEventId = () => `evt_${randomBytes(9).toString('base64url')}`;

const eventOf = (
  at: string,
  action: 'close-configured' | 'closed',
  requestId: string,
  extra: Partial<EditorialEvent>,
): EditorialEvent => ({
  id: newEventId(),
  at,
  actor: action === 'closed' ? 'system' : 'mati',
  action,
  requestId,
  ...extra,
  rulesVersion: RULES_VERSION,
});

/** Cambia el horario del cierre (Mati). Rige desde el próximo cierre; no quita protección dada. */
export async function setCloseConfig(
  store: EditorialStore,
  input: unknown,
  clock: Date | (() => Date) = () => new Date(),
  reason?: string,
): Promise<CloseConfig> {
  const uow = new UnitOfWork(store);
  const current =
    (await uow.get<
      Record<string, unknown> & { effectiveClose?: { week: ProtectedWeek; at: string } }
    >(CLOSE_CONFIG_KEY.pk, CLOSE_CONFIG_KEY.date)) ?? {};
  const now = typeof clock === 'function' ? clock : () => clock;
  // Un cambio parcial (solo la hora, por ejemplo) conserva el resto del horario vigente.
  const partial = typeof input === 'object' && input !== null ? input : {};
  const previousConfig = parseCloseConfig(current.close);
  const config = parseCloseConfig({ ...previousConfig, ...partial });
  const at = now().toISOString();
  const event = eventOf(at, 'close-configured', `req_${randomBytes(9).toString('base64url')}`, {
    before: parseCloseConfig(current.close),
    after: config,
    ...(reason !== undefined && { reason }),
  });
  await uow.put(`EVENT#${at.slice(0, 4)}`, `${at}#${event.id}`, event);
  const changedAt = now();
  const previous = effectiveClose(changedAt, previousConfig, current.effectiveClose);
  const next = lastScheduledClose(changedAt, config);
  await uow.put(CLOSE_CONFIG_KEY.pk, CLOSE_CONFIG_KEY.date, {
    ...current,
    close: config,
    ...(previous.week.to > next.week.to && {
      effectiveClose: { week: previous.week, at: previous.at.toISOString() },
    }),
  });
  await store.transact(uow.writes());
  return config;
}

/**
 * Registra el cierre de una semana una sola vez (Put condicional). Devuelve `already` si otra
 * corrida ya lo registró: el trabajo del cierre es idempotente y puede haberse hecho dos veces.
 */
export async function recordClose(
  store: EditorialStore,
  close: ScheduledClose,
  summary: Record<string, number | string[]>,
  now: Date = new Date(),
): Promise<'recorded' | 'already'> {
  const key = closeRecordKey(close.week);
  if (await store.get(JOB, key)) return 'already';
  const at = now.toISOString();
  const requestId = `close_${close.week.from}`;
  const event = eventOf(at, 'closed', requestId, {
    after: { week: close.week, scheduledAt: close.at.toISOString(), ...summary },
  });
  try {
    await store.transact([
      {
        type: 'put',
        item: {
          pk: JOB,
          date: key,
          version: 1,
          data: { week: close.week, scheduledAt: close.at.toISOString(), closedAt: at, summary },
        },
        expect: 'absent',
      },
      {
        type: 'put',
        item: { pk: `EVENT#${at.slice(0, 4)}`, date: `${at}#${event.id}`, version: 1, data: event },
        expect: 'absent',
      },
    ]);
    return 'recorded';
  } catch (error) {
    if (error instanceof EditorialConflictError) return 'already';
    throw error;
  }
}

/**
 * Lector de protección para el calendario y las próximas publicaciones de X: una lectura del
 * cierre por consulta, la misma regla que usan el cierre y la contingencia.
 */
export function createProtectionReader({
  store,
  now = () => new Date(),
  publicationStart = PUBLICATION_START_DATE,
}: {
  store: EditorialStore;
  now?: () => Date;
  publicationStart?: IsoDate;
}): () => Promise<{ protectedThrough: IsoDate; of(date: IsoDate): DateProtection }> {
  return async () => {
    const at = now();
    const { protectedThrough: through } = await protectionStatus({ store, now: at });
    return {
      protectedThrough: through,
      of: (date) => dateProtection(date, through, at, publicationStart),
    };
  };
}

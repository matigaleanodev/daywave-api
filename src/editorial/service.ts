/**
 * Único camino de escritura editorial: cada operación valida, escribe en una transacción
 * condicional, deja historial y recalcula la proyección pública de las fechas que toca.
 * La CLI y la futura API protegida llaman a estas funciones.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { CatalogRepository } from '../catalog/repository.ts';
import type { Resolution, Resolver, SongInput } from '../catalog/resolve.ts';
import {
  CatalogInputError,
  changedFields,
  createCatalogService,
  enrichmentInput,
  type CatalogService,
  type Correction,
} from '../catalog/service.ts';
import type { Artist, Work } from '../catalog/types.ts';
import { addDays, getLocalDate, isIsoDate, type IsoDate } from '../shared/dates.ts';
import { isPublicSomewhere, PUBLICATION_START_DATE } from '../tracks/publication.ts';
import { EDITORIAL_MARKER, LEGACY_WRITES } from '../tracks/legacy-guard.ts';
import {
  approvalsOf,
  candidateOf,
  fingerprintOf,
  loadSong,
  noteIssues,
  notesHashOf,
  type Song,
} from './context.ts';
import { evaluate, type Assigned, type Candidate } from './rules.ts';
import { EditorialConflictError, type EditorialStore } from './store.ts';
import {
  ALBUM_WINDOW_DAYS,
  RULES_VERSION,
  type Actor,
  type Claim,
  type Day,
  type EditorialEvent,
  type EditorialException,
  type Entry,
  type Evaluation,
  type EventAction,
  type Link,
  type Notes,
  type Veto,
} from './types.ts';
import { UnitOfWork } from './unit-of-work.ts';
import {
  describeProblems,
  evidenceOf,
  readEphemeris,
  reservationProblems,
  usageProblems,
} from './ephemeris-use.ts';
import { exceptionSupport } from '../ephemeris/model.ts';
import {
  composeEntryXPost,
  viewXPost,
  X_NEXT_DEFAULT_COUNT,
  X_NEXT_MAX_COUNT,
  X_NEXT_TIME_ZONE,
  xNoteApproved,
  xNoteHashOf,
  xNoteIssues,
  xPostIssue,
  type XPostStatus,
  type XPostView,
} from './x-note.ts';
import { availabilityOf, type LinkWithAvailability } from './availability.ts';
import { ALERT_PARTITION, openAlert } from './alerts.ts';
import { CLOSE_CONFIG_KEY, lastScheduledClose, protectionStatus } from './weekly-close.ts';
import { findDescriptionIssues } from '../tracks/description.ts';
import {
  EXTRA_ID_PATTERN,
  EXTRA_PARTITION,
  extraKey,
  isInstant,
  isWithinPublishWindow,
  publishWindow,
  type ExtraEdition,
} from './extra.ts';
import { createExtraReader } from './extra-reader.ts';
import {
  identificationOf,
  parseIdentification,
  sameIdentification,
  withoutSpotifyFields,
  type LinkIdentification,
} from './identification.ts';

/** Formato de los identificadores de idempotencia de las órdenes (CLI, API y tick). */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

export type EditorialErrorCode =
  | 'INVALID'
  | 'NOT_FOUND'
  | 'RULE_VIOLATION'
  | 'REVIEW_REQUIRED'
  | 'DATE_TAKEN'
  | 'PINNED'
  | 'PROTECTED'
  | 'ALREADY_VISIBLE'
  | 'VERSION_CONFLICT'
  | 'REQUEST_REUSED'
  | 'ALREADY_EXISTS'
  | 'PROVIDER_UNAVAILABLE';

export class EditorialError extends Error {
  readonly code: EditorialErrorCode;
  readonly evaluation: Evaluation | undefined;

  constructor(code: EditorialErrorCode, message: string, evaluation?: Evaluation) {
    super(message);
    this.name = 'EditorialError';
    this.code = code;
    this.evaluation = evaluation;
  }
}

export interface Command {
  /** Repetir la orden con el mismo identificador devuelve el resultado anterior. */
  requestId?: string;
  actor?: Actor;
  /** Identidad verificada por la frontera de autorización, separada del rol editorial. */
  principal?: string;
  reason?: string;
  dryRun?: boolean;
}

/** Pedido explícito de Mati para una extraordinaria. El motivo va en `Command.reason` (D-12). */
export interface ExtraRequest {
  date: IsoDate;
  /** Instante UTC (`…Z`) desde el que se ve, dentro de la fecha editorial en alguna zona. */
  publishAt: string;
  workId: string;
  /** Por defecto, la grabación preferida de la obra. */
  recordingId?: string;
  notes: { es: string; en: string };
  ephemerisId?: string;
  guideVersion?: string;
  promptVersion?: string;
  /** Saltear D-2 solo con una excepción explícita (E-3 para la decisión de Mati). */
  exception?: EditorialException;
  /** Revisiones resueltas por Mati para esta extraordinaria. */
  accept?: string[];
}

export interface Publication {
  date: IsoDate;
  published: boolean;
  /** Por qué la fecha no puede proyectarse. */
  pending: string[];
}

export interface Outcome<T> {
  data: T;
  evaluation?: Evaluation;
  publication?: Publication[];
  warnings: string[];
  requestId: string;
  dryRun: boolean;
  replayed: boolean;
  eventId?: string;
}

interface Result<T> {
  data: T;
  evaluation?: Evaluation;
  publication?: Publication[];
  warnings?: string[];
  eventId?: string;
}

/** Revalidación de una fecha. Solo códigos y fechas: nunca títulos ni artistas. */
export interface DateAssessment {
  date: IsoDate;
  entryId?: string;
  pinned: boolean;
  visible: boolean;
  /** Firme por el cierre semanal y todavía no visible. */
  protected: boolean;
  /**
   * `compromised`: no puede publicarse (regla dura, veto, dato inválido, pista no disponible).
   * `review`: necesita una decisión de Mati. `incomplete`: falta una pieza (enlace o notas)
   * que no justifica reemplazar la canción. `gap`: fecha sin edición.
   */
  status: 'ok' | 'gap' | 'compromised' | 'review' | 'incomplete';
  blocking: string[];
  review: string[];
  warnings: string[];
  pending: string[];
  availability?: 'ok' | 'unavailable' | 'unknown';
}

/** Evaluación de solo lectura de una canción para una fecha (curador en sombra). */
export interface CandidateAssessment {
  date: IsoDate;
  workId: string;
  recordingId: string;
  candidate: Candidate;
  dateStatus: {
    visible: boolean;
    /** Firme por el cierre semanal y todavía no visible (D-11). */
    protected: boolean;
    pinned: boolean;
    occupiedBy?: string;
    reservedFor: string[];
  };
  evaluation: Evaluation;
  /** Por qué la efeméride pedida no respalda la fecha; la excepción no se aplica. */
  ephemerisProblems: string[];
}

export interface WindowAssessment {
  from: IsoDate;
  to: IsoDate;
  protectedThrough?: IsoDate;
  dates: DateAssessment[];
}

/** Motivos de `pendingOf` que impiden publicar la canción elegida. */
const HARD_PENDING = new Set([
  'veto',
  'rechazada',
  'genero-excluido',
  'datos',
  'spotify-no-disponible',
]);
const MAX_WINDOW_DAYS = 62;

const MAX_ATTEMPTS = 6;
/** Más fechas que estas no caben, con sus lecturas, en una transacción de 100 ítems. */
const MAX_ATOMIC_DATES = 8;
/** Pasos de MusicBrainz sin los cuales no se sabe qué obra es; el resto degrada sin rebajar. */
const IDENTITY_STEPS = new Set(['artist search', 'artist', 'recording search', 'recording']);
const NEAR_DAYS = ALBUM_WINDOW_DAYS;

const newToken = () => randomBytes(9).toString('base64url');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const claimKey = (date: IsoDate, workId: string) => `work#${date.slice(0, 4)}#${workId}`;
const canonical = (value: unknown) =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  );

export function createEditorialService({
  store,
  catalog,
  now = () => new Date(),
  newId = newToken,
  publicationStart = PUBLICATION_START_DATE,
}: {
  store: EditorialStore;
  catalog: CatalogRepository;
  now?: () => Date;
  newId?: () => string;
  publicationStart?: IsoDate;
}) {
  const stamp = () => now().toISOString();
  const visible = (date: IsoDate) => isPublicSomewhere(date, now(), publicationStart);
  const fail = (code: EditorialErrorCode, message: string, evaluation?: Evaluation): never => {
    throw new EditorialError(code, message, evaluation);
  };

  function verifyUnpublished(dates: readonly IsoDate[]) {
    const published = dates.find(visible);
    if (published) fail('ALREADY_VISIBLE', `${published} ya alcanzó su umbral de publicación`);
  }

  /** Contexto de una orden: lecturas verificadas y eventos que se guardan con ella. */
  interface Tx {
    uow: UnitOfWork;
    actor: Actor;
    principal: string | undefined;
    reason: string | undefined;
    requestId: string;
    /** Agrega un evento al historial de la orden y devuelve su id. */
    event(
      action: EventAction,
      extra: Partial<EditorialEvent> & { date?: IsoDate | undefined },
    ): string;
  }

  async function execute<T>(
    name: string,
    payload: unknown,
    command: Command,
    body: (tx: Tx) => Promise<Result<T>>,
    beforeCommit?: () => void,
  ): Promise<Outcome<T>> {
    const {
      requestId = `req_${newId()}`,
      actor = 'mati',
      principal,
      reason,
      dryRun = false,
    } = command;
    if (!REQUEST_ID_PATTERN.test(requestId)) fail('INVALID', 'requestId no válido');
    const fingerprint = createHash('sha256')
      .update(canonical([name, payload, actor, reason ?? null, ...(principal ? [principal] : [])]))
      .digest('hex');
    let conflict: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const uow = new UnitOfWork(store);
      const previous = await uow.get<{ fingerprint: string; result: Result<T> }>('REQ', requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) {
          fail('REQUEST_REUSED', `requestId ${requestId} ya se usó con otra orden`);
        }
        const { warnings = [], ...result } = previous.result;
        return { ...result, warnings, requestId, dryRun: false, replayed: true };
      }
      const events: EditorialEvent[] = [];
      const at = stamp();
      const result = await body({
        uow,
        actor,
        principal,
        reason,
        requestId,
        event: (action, { date, ...extra }) => {
          const id = `evt_${newId()}`;
          events.push({
            id,
            at,
            actor,
            ...(principal && { principal }),
            action,
            requestId,
            ...(date !== undefined && { date }),
            ...(reason !== undefined && { reason }),
            ...extra,
            rulesVersion: RULES_VERSION,
          });
          return id;
        },
      });
      if (!dryRun && events[0]) result.eventId = events[0].id;
      const { warnings = [], ...rest } = result;
      const outcome = { ...rest, warnings, requestId, dryRun, replayed: false };
      if (dryRun) return outcome;
      for (const event of events) {
        await uow.put(`EVENT#${at.slice(0, 4)}`, `${event.at}#${event.id}`, event);
      }
      await uow.put('REQ', requestId, { fingerprint, result, at });
      try {
        const writes = uow.writes();
        beforeCommit?.();
        // Puede haberse alcanzado el umbral mientras preparábamos historial y proyección.
        // Recomponer conserva el historial público y permite guardar el resto de la orden.
        if (
          events.some((event) => event.action === 'withdrawn' && event.date && visible(event.date))
        )
          continue;
        await store.transact(writes);
        return outcome;
      } catch (error) {
        if (!(error instanceof EditorialConflictError)) throw error;
        conflict = error;
        await sleep(5 * (attempt + 1) + Math.random() * 10);
      }
    }
    throw new EditorialError(
      'VERSION_CONFLICT',
      `Otra escritura se adelantó (${conflict instanceof Error ? conflict.message : 'contención'})`,
    );
  }

  const need = async <T>(uow: UnitOfWork, pk: string, key: string, what: string): Promise<T> =>
    (await uow.get<T>(pk, key)) ?? fail('NOT_FOUND', `No existe ${what} ${key}`);

  async function songOf(uow: UnitOfWork, entry: Entry): Promise<Song> {
    // Leer la obra por su clave la condiciona en la transacción: una fusión o corrección choca.
    const work = await need<Work>(uow, 'WORK', entry.workId, 'la obra');
    if (work.mergedInto) fail('INVALID', `${work.id} está fusionada en ${work.mergedInto}`);
    const song = await loadSong(catalog, work, entry.recordingId);
    return song ?? fail('NOT_FOUND', `La obra no tiene la grabación ${entry.recordingId}`);
  }

  const vetoesOf = (uow: UnitOfWork, song: Song) =>
    Promise.all([
      uow.get<Veto>('VETO', `work#${song.work.id}`),
      uow.get<Veto>('VETO', `artist#${song.recording.artistId}`),
    ]);

  const vetoedBy = ([work, artist]: (Veto | undefined)[]) => ({
    work: work?.active ? work.reason : undefined,
    artist: artist?.active ? artist.reason : undefined,
  });

  /** Guardianes: cualquier otra escritura sobre el mismo artista, título u obra provoca conflicto. */
  async function touch(uow: UnitOfWork, pk: string, key: string, data: unknown = {}) {
    await uow.put(pk, key, (await uow.get(pk, key)) ?? data);
  }

  async function guardArtist(
    uow: UnitOfWork,
    artistId: string,
    change: { add?: IsoDate; remove?: IsoDate[] } = {},
  ) {
    const key = `art#${artistId}`;
    const current = (await uow.get<{ dates: IsoDate[] }>('ARTIST', key))?.dates ?? [];
    const dates = current.filter((d) => !change.remove?.includes(d) && d !== change.add);
    if (change.add) dates.push(change.add);
    await uow.put('ARTIST', key, { dates: dates.sort() });
  }

  const guardRecording = (uow: UnitOfWork, recordingId: string) =>
    touch(uow, 'GUARD', `rec#${recordingId}`);

  /** Guarda la grabación que hoy ocupa la fecha, antes de leer lo que la fecha proyecta. */
  async function guardOccupant(uow: UnitOfWork, date: IsoDate) {
    const day = await uow.get<Day>('DAY', date);
    const entry = day?.entryId ? await uow.get<Entry>('ENTRY', day.entryId) : undefined;
    if (entry) await guardRecording(uow, entry.recordingId);
  }

  const entryList = async () => (await store.list('ENTRY')).map((item) => item.data as Entry);

  /**
   * Fechas asignadas entre `start` y `end` con sus hechos, y las cargadas por la vía antigua sin
   * adoptar. `skip` deja afuera fechas antes de leer sus datos; con `tolerant`, una fecha que
   * referencia datos faltantes se informa en `broken` en vez de hacer fallar la lectura.
   */
  async function assignedFacts(
    start: IsoDate,
    end: IsoDate,
    {
      skip = () => false,
      tolerant = false,
    }: { skip?: (day: Day) => boolean; tolerant?: boolean } = {},
  ) {
    const days = (await store.list('DAY', { from: start, to: end })).map((i) => i.data as Day);
    const entries = new Map((await entryList()).map((e) => [e.id, e]));
    const works = new Map((await catalog.listWorks()).map((w) => [w.id, w]));
    const others: Assigned[] = [];
    const broken: IsoDate[] = [];
    for (const day of days) {
      if (!day.entryId || skip(day)) continue;
      const entry = entries.get(day.entryId);
      const work = entry && works.get(entry.workId);
      const song = entry && work && (await loadSong(catalog, work, entry.recordingId));
      if (!entry || !song) {
        if (tolerant) {
          broken.push(day.date);
          continue;
        }
        fail('INVALID', `La fecha ${day.date} referencia datos que faltan en el catálogo`);
      }
      others.push({ ...candidateOf(song as Song), date: day.date, entryId: day.entryId });
    }
    const managed = new Set(days.map((d) => d.date));
    // Sin adoptar es solo lo que escribió la vía antigua, que nunca guarda `workId`. Una
    // proyección propia (con `workId`) sale en la misma transacción que su día: si aquí aparece
    // sin él, es otra orden confirmada entre los dos listados, no una carga antigua. Los choques
    // con esa orden los resuelven los guardianes, el reclamo y el día en la transacción.
    const unadopted = (await store.list('TRACK', { from: start, to: end }))
      .filter((i) => !managed.has(i.date) && i.workId === undefined)
      .map((i) => i.date);
    return { days, others, unadopted, broken };
  }

  const yearSpan = (from: IsoDate, to: IsoDate) => ({
    start: addDays(`${from.slice(0, 4)}-01-01`, -NEAR_DAYS),
    end: addDays(`${to.slice(0, 4)}-12-31`, NEAR_DAYS),
  });

  const extraReader = createExtraReader(store);

  /**
   * Extraordinarias entre `start` y `end` como hechos para D-1 y D-2. Cuentan para las
   * asignaciones nuevas; la revalidación de fechas ya programadas no las usa (política §4).
   */
  async function extraFacts(start: IsoDate, end: IsoDate): Promise<Assigned[]> {
    const facts: Assigned[] = [];
    for (const extra of await extraReader.listExtras({ from: start, to: end })) {
      const work = await catalog.getWork(extra.workId);
      const song = work && (await loadSong(catalog, work, extra.recordingId));
      if (!song) fail('INVALID', `La extraordinaria ${extra.date} referencia datos que faltan`);
      facts.push({
        ...candidateOf(song as Song),
        date: extra.editionDate,
        entryId: `extra:${extra.id}`,
      });
    }
    return facts;
  }

  /**
   * Todas las fechas asignadas del año de `date` y alrededor, con sus hechos. Las extraordinarias
   * se suman solo para una asignación nueva: una ordinaria que ya ocupa su fecha no se reevalúa
   * contra extras posteriores (política §4), y su obra ya está reclamada para D-1.
   */
  async function neighbours(
    date: IsoDate,
    excluded: { entryId: string; dates: IsoDate[] },
    { extras = true } = {},
  ) {
    const { start, end } = yearSpan(date, date);
    const { others, unadopted } = await assignedFacts(start, end, {
      skip: (day) => day.entryId === excluded.entryId || excluded.dates.includes(day.date),
    });
    return { others: extras ? [...others, ...(await extraFacts(start, end))] : others, unadopted };
  }

  /**
   * Motivos por los que una fecha no puede proyectarse, con lo que se leyó para decidirlo. La
   * proyección pública y la consulta de X usan las mismas reglas.
   */
  async function pendingOf(uow: UnitOfWork, date: IsoDate) {
    const day = await uow.get<Day>('DAY', date);
    if (!day?.entryId) return { pending: ['sin-edicion'] };
    const entry = await need<Entry>(uow, 'ENTRY', day.entryId, 'la entrada');
    const song = await songOf(uow, entry);
    const vetoes = await vetoesOf(uow, song);
    const approvals = approvalsOf(entry, song, vetoes);
    const link = await uow.get<Link>('LINK', `spotify#${entry.recordingId}`);
    const candidate = candidateOf(song, entry);
    const pending: string[] = [];
    if (approvals.status === 'vetoed') pending.push('veto');
    if (approvals.status === 'rejected') pending.push('rechazada');
    if (!approvals.selection) pending.push('seleccion-sin-aprobar');
    if (!approvals.notes) pending.push('notas-sin-aprobar');
    if (candidate.genre === 'rejected') pending.push('genero-excluido');
    if (candidate.album === undefined || candidate.year === undefined) pending.push('datos');
    if (!link) pending.push('sin-enlace-de-spotify');
    else if (availabilityOf(link) === 'unavailable') pending.push('spotify-no-disponible');
    return { pending, entry, song, link, candidate };
  }

  /** Aptitud para publicación y proyección `TRACK` de una fecha, según el estado ya preparado. */
  async function project(tx: Tx, date: IsoDate): Promise<Publication> {
    const { uow } = tx;
    const { pending, entry, song, link, candidate } = await pendingOf(uow, date);
    const current = await uow.getRaw('TRACK', date);
    let track: Record<string, unknown> | undefined;
    if (entry && song && candidate && pending.length === 0 && link) {
      track = {
        pk: 'TRACK',
        date,
        title: song.work.title.value,
        artist: song.recording.credit,
        album: candidate.album,
        releaseYear: candidate.year,
        selectionCriterion: 'editorial',
        description: entry.notes.es,
        descriptionEn: entry.notes.en,
        createdAt: (current?.createdAt as string | undefined) ?? stamp(),
        workId: entry.workId,
        recordingId: entry.recordingId,
        rulesVersion: RULES_VERSION,
      };
    }
    if (track) {
      if (!current || canonical(current) !== canonical(track)) {
        await uow.putRaw(track as never);
        // Una proyección legada puede traer campos de Spotify: el historial nunca los copia.
        tx.event('published', {
          date,
          before: current ? withoutSpotifyFields(current) : undefined,
          after: track,
        });
      }
      return { date, published: true, pending };
    }
    // D-8: lo que ya se vio en alguna zona no se borra. Solo se retiran proyecciones propias.
    if (current?.workId && !visible(date)) {
      await uow.delete('TRACK', date);
      tx.event('withdrawn', { date, before: withoutSpotifyFields(current), after: { pending } });
      return { date, published: false, pending };
    }
    return { date, published: current !== null, pending };
  }

  type Facts = Awaited<ReturnType<typeof assignedFacts>>;

  /** Evalúa una fecha asignada con el mismo motor que la asignación y la carga. */
  async function assessDate(
    date: IsoDate,
    day: Day | undefined,
    facts: Facts,
    through: IsoDate | undefined,
  ): Promise<DateAssessment> {
    const shown = visible(date);
    const base = {
      date,
      pinned: day?.pinned ?? false,
      visible: shown,
      protected: through !== undefined && date <= through && !shown,
      blocking: [] as string[],
      review: [] as string[],
      warnings: [] as string[],
      pending: [] as string[],
    };
    if (!day?.entryId) return { ...base, status: 'gap', pending: ['sin-edicion'] };
    const assigned = { ...base, entryId: day.entryId };
    if (facts.broken.includes(date)) {
      return { ...assigned, status: 'compromised', blocking: ['catalogo:faltan-datos'] };
    }
    const uow = new UnitOfWork(store);
    let read: Awaited<ReturnType<typeof pendingOf>>;
    try {
      read = await pendingOf(uow, date);
    } catch (error) {
      if (!(error instanceof EditorialError)) throw error;
      return { ...assigned, status: 'compromised', blocking: [`catalogo:${error.code}`] };
    }
    const { pending, entry, song, link, candidate } = read;
    if (!entry || !song || !candidate) return { ...assigned, status: 'gap', pending };
    const evaluation = evaluate({
      candidate,
      date,
      others: facts.others.filter((o) => o.date !== date && o.entryId !== entry.id),
      unadopted: facts.unadopted,
      vetoed: vetoedBy(await vetoesOf(uow, song)),
      exception: day.exception,
      // La excepción guardada ya la autorizó quien asignó: se revalida tal como se registró.
      actor: 'mati',
      accepted: [...new Set([...day.acceptedReviews, ...(entry.selection?.acceptedReviews ?? [])])],
    });
    const code = (r: { rule: string; code: string }) => `${r.rule}:${r.code}`;
    // Solo vale la disponibilidad comprobada para la pista enlazada hoy.
    const availability = link ? availabilityOf(link) : undefined;
    const blocking = [
      ...evaluation.blocking.map(code),
      ...pending.filter((p) => HARD_PENDING.has(p)),
    ];
    const review = [
      ...evaluation.review.map(code),
      ...pending.filter((p) => p === 'seleccion-sin-aprobar'),
    ];
    return {
      ...assigned,
      status:
        blocking.length > 0
          ? 'compromised'
          : review.length > 0
            ? 'review'
            : pending.length > 0
              ? 'incomplete'
              : 'ok',
      blocking,
      review,
      warnings: evaluation.warnings.map(code),
      pending,
      ...(availability && { availability }),
    };
  }

  const checkRevision = (entry: Entry, expected: number | undefined) => {
    if (expected !== undefined && expected !== entry.revision) {
      fail('VERSION_CONFLICT', `La propuesta está en la versión ${entry.revision}, no ${expected}`);
    }
  };

  const onlyMati = (actor: Actor) => {
    if (actor !== 'mati')
      fail('RULE_VIOLATION', 'La operación requiere a Mati (autonomía apagada)');
  };

  const enforce = (evaluation: Evaluation) => {
    const list = (rules: Evaluation['blocking']) =>
      rules.map((r) => `${r.rule} [${r.code}] ${r.message}`).join('; ');
    if (evaluation.blocking.length > 0) {
      fail('RULE_VIOLATION', list(evaluation.blocking), evaluation);
    }
    if (evaluation.review.length > 0) {
      fail('REVIEW_REQUIRED', `Requiere revisión: ${list(evaluation.review)}`, evaluation);
    }
  };

  async function checkDayVersion(uow: UnitOfWork, date: IsoDate, expected: number | undefined) {
    if (expected === undefined) return;
    const version = (await uow.getRaw('DAY', date))?.version ?? 0;
    if (version !== expected)
      fail('VERSION_CONFLICT', `${date} está en la versión ${version}, no ${expected}`);
  }

  /** La API respeta tanto el cierre efectivo como su configuración al confirmar una orden. */
  async function administrativeProtection(
    tx: Tx,
    dates: IsoDate[],
    override: boolean | undefined,
  ): Promise<() => void> {
    if (!tx.principal || (override && tx.reason?.trim())) return () => {};
    await tx.uow.getRaw(CLOSE_CONFIG_KEY.pk, CLOSE_CONFIG_KEY.date);
    const { config, protectedThrough } = await protectionStatus({ store, now: now() });
    const verify = () => {
      const scheduled = lastScheduledClose(now(), config).week.to;
      for (const date of dates) {
        if (!visible(date) && (date <= protectedThrough || date <= scheduled)) {
          fail('PROTECTED', `${date} está protegida por el cierre semanal`);
        }
      }
    };
    verify();
    return verify;
  }

  /**
   * Cierre semanal para lo que mueve una efeméride (E-1, E-2, reservas): vale siempre, con o sin
   * principal y aun con override. Después del cierre ni una efeméride ni una noticia cambian una
   * fecha protegida (política 1.2 §5); para eso queda E-3, que es de Mati.
   */
  async function ephemerisProtection(uow: UnitOfWork, date: IsoDate): Promise<() => void> {
    await uow.getRaw(CLOSE_CONFIG_KEY.pk, CLOSE_CONFIG_KEY.date);
    const { config, protectedThrough } = await protectionStatus({ store, now: now() });
    const verify = () => {
      if (visible(date)) fail('ALREADY_VISIBLE', `${date} ya es visible en algún huso`);
      const scheduled = lastScheduledClose(now(), config).week.to;
      if (date <= protectedThrough || date <= scheduled) {
        fail('PROTECTED', `${date} está protegida por el cierre semanal`);
      }
    };
    verify();
    return verify;
  }

  /**
   * Efeméride que respalda una asignación: E-1/E-2 contrastadas con el registro (la evidencia sale
   * del registro, no del cliente) o una efeméride usada sin excepción. Una etiqueta o un texto
   * libre no alcanzan, y una efeméride inexistente, pendiente o rechazada no respalda nada.
   */
  async function ephemerisFor(
    tx: Tx,
    date: IsoDate,
    options: { exception?: EditorialException; ephemerisId?: string },
    song: { artistId: string; workId: string },
  ): Promise<{ exception?: EditorialException; ephemerisId?: string; verify?: () => void }> {
    const { exception } = options;
    const needsEvent = exception?.kind === 'E-1' || exception?.kind === 'E-2';
    if (exception && !needsEvent) {
      if (exception.ephemerisId !== undefined)
        fail('INVALID', `${exception.kind} no lleva efeméride`);
      if (options.ephemerisId === undefined) return { exception };
    }
    if (needsEvent && exception?.ephemerisId === undefined) {
      fail('RULE_VIOLATION', `${exception?.kind} necesita una efeméride registrada y verificada`);
    }
    const id = needsEvent ? exception?.ephemerisId : options.ephemerisId;
    if (id === undefined) return {};
    if (options.ephemerisId !== undefined && options.ephemerisId !== id) {
      fail('INVALID', 'La excepción y la edición nombran efemérides distintas');
    }
    const eph =
      (await readEphemeris(tx.uow, id)) ?? fail('RULE_VIOLATION', `La efeméride ${id} no existe`);
    if (!needsEvent || !exception) {
      const problems = usageProblems(eph, date, song);
      if (problems.length > 0) {
        fail('RULE_VIOLATION', `La efeméride ${eph.id} ${describeProblems(problems)}`);
      }
      return { ...(exception && { exception }), ephemerisId: eph.id };
    }
    const { problems } = exceptionSupport(eph, exception.kind as 'E-1' | 'E-2', date, song);
    if (problems.length > 0) {
      fail(
        'RULE_VIOLATION',
        `${exception.kind}: la efeméride ${eph.id} ${describeProblems(problems)}`,
      );
    }
    const verify = await ephemerisProtection(tx.uow, date);
    return {
      exception: {
        kind: exception.kind,
        reason: exception.reason,
        evidence: evidenceOf(eph),
        ephemerisId: eph.id,
      },
      ephemerisId: eph.id,
      verify,
    };
  }

  /**
   * Guardar de nuevo la misma entrada reutiliza su E-1/E-2: se contrasta con el registro como una
   * excepción nueva. Si ya no la respalda, la orden manual se rechaza (no se quita en silencio).
   * La revalidación del tick no pasa por aquí: conserva lo guardado (D3-6).
   */
  async function recheckStoredException(
    tx: Tx,
    date: IsoDate,
    exception: EditorialException,
    song: { artistId: string; workId: string },
  ) {
    if (exception.kind !== 'E-1' && exception.kind !== 'E-2') return;
    const stale = (detail: string) =>
      fail(
        'RULE_VIOLATION',
        `${exception.kind} guardada en ${date}: ${detail}; quitá la excepción o elegí otra efeméride`,
      );
    const id = exception.ephemerisId ?? stale('no nombra una efeméride registrada');
    const eph = (await readEphemeris(tx.uow, id)) ?? stale(`la efeméride ${id} no existe`);
    const { problems } = exceptionSupport(eph, exception.kind, date, song);
    if (problems.length > 0) stale(`la efeméride ${eph.id} ${describeProblems(problems)}`);
  }

  /** Para órdenes sobre una fecha: falla si hoy la ocupa otra entrada que la esperada. */
  const checkOccupant = (day: Day, expected: string | undefined) => {
    if (expected !== undefined && day.entryId !== expected) {
      fail(
        'VERSION_CONFLICT',
        `${day.date} la ocupa ${day.entryId ?? 'ninguna entrada'}, no ${expected}`,
      );
    }
  };

  async function approveEntry(tx: Tx, entry: Entry, accept: readonly string[]) {
    // El curador autónomo (`system`) aprueba solo lo que cumple las reglas sin resolver revisiones.
    if (tx.actor !== 'system' || accept.length > 0) onlyMati(tx.actor);
    if (entry.state === 'rejected') fail('RULE_VIOLATION', 'La propuesta fue rechazada');
    const song = await songOf(tx.uow, entry);
    const vetoes = await vetoesOf(tx.uow, song);
    const before = approvalsOf(entry, song, vetoes);
    // Lo aceptado antes solo vale si los datos revisados siguen siendo los mismos.
    const inherited = before.selection ? (entry.selection?.acceptedReviews ?? []) : [];
    const accepted = [...new Set([...inherited, ...accept])].sort();
    const evaluation = evaluate({
      candidate: candidateOf(song, entry),
      vetoed: vetoedBy(vetoes),
      actor: tx.actor,
      ...(tx.principal && { principal: tx.principal }),
      accepted,
    });
    enforce(evaluation);
    if (entry.date && entry.dateBound && entry.dateBound !== entry.date) {
      fail('RULE_VIOLATION', `Las notas son para ${entry.dateBound}, no para ${entry.date}`);
    }
    const issues = noteIssues(entry);
    const present = issues.filter((issue) => !issue.startsWith('falta'));
    if (present.length > 0) fail('INVALID', present.join('; '));
    const at = stamp();
    if (!before.selection) {
      entry.selection = {
        revision: entry.revision,
        fingerprint: fingerprintOf(song),
        at,
        actor: tx.actor,
        ...(tx.principal && { principal: tx.principal }),
        reason: tx.reason ?? 'aprobación editorial',
        acceptedReviews: accepted,
        rulesVersion: evaluation.rulesVersion,
        evaluated: evaluation.evaluated,
      };
    }
    if (issues.length === 0 && !before.notes) {
      entry.notesApproval = {
        revision: entry.revision,
        hash: notesHashOf(entry),
        at,
        actor: tx.actor,
        ...(tx.principal && { principal: tx.principal }),
      };
    }
    entry.state = issues.length === 0 ? 'approved' : 'candidate';
    await tx.uow.put('ENTRY', entry.id, entry);
    tx.event('approved', {
      entryId: entry.id,
      workId: entry.workId,
      date: entry.date,
      revision: entry.revision,
      after: { selection: true, notes: issues.length === 0, accepted },
    });
    return { evaluation, warnings: issues };
  }

  /** Saca la entrada de su fecha: reclamo y guardianes. No toca la proyección. */
  async function release(tx: Tx, entry: Entry, date: IsoDate, { keepClaim = false } = {}) {
    const song = await songOf(tx.uow, entry);
    if (!keepClaim) await tx.uow.delete('CLAIM', claimKey(date, entry.workId));
    await guardArtist(tx.uow, song.recording.artistId, { remove: [date] });
    await touch(tx.uow, 'GUARD', `title#${candidateOf(song).titleKey}`);
    await touch(tx.uow, 'WORKREF', entry.workId);
    await guardRecording(tx.uow, entry.recordingId);
    delete entry.date;
  }

  async function syncAll(tx: Tx, dates: IsoDate[]) {
    const publication: Publication[] = [];
    for (const date of dates) publication.push(await project(tx, date));
    return publication;
  }

  /**
   * El catálogo dentro de una orden: obra y artista se leen por la unidad de trabajo y quedan
   * condicionados en la misma transacción que el historial y la idempotencia.
   */
  function catalogIn(uow: UnitOfWork): CatalogRepository {
    return {
      getWork: async (id) => (await uow.get<Work>('WORK', id)) ?? null,
      getArtist: async (id) => (await uow.get<Artist>('CATART', id)) ?? null,
      // Las referencias no tienen versión: se leen aparte y una nueva exige la clave libre.
      getXref: async (key) =>
        ((await store.get('XREF', key))?.target as string | undefined) ?? null,
      listWorks: () => catalog.listWorks(),
      isReferenced: async (id) => (await uow.getRaw('WORKREF', id)) !== null,
      async commit({ works = [], artists = [], xrefs = [], retiring = [], copy }) {
        if (copy || retiring.length > 0 || xrefs.some((x) => x.expected !== undefined)) {
          throw new Error('Las fusiones y copias del catálogo no pasan por la API');
        }
        const versioned = async (pk: string, item: Work | Artist) => {
          const current = (await uow.getRaw(pk, item.id))?.version ?? 0;
          if (item.version !== current + 1) fail('VERSION_CONFLICT', `${pk} ${item.id} cambió`);
          await uow.put(pk, item.id, item);
        };
        for (const work of works) await versioned('WORK', work);
        for (const artist of artists) await versioned('CATART', artist);
        for (const { key, target } of xrefs) {
          if (await uow.getRaw('XREF', key))
            fail('VERSION_CONFLICT', 'Otra obra tomó la referencia');
          await uow.putRaw({ pk: 'XREF', date: key, target });
        }
      },
    };
  }

  /**
   * Escritura del catálogo canónico con las garantías de una orden editorial: motivo, principal,
   * precondición de versión, historial e idempotencia en una transacción. Las fechas futuras de la
   * obra se reproyectan en la misma orden; las ya visibles no se tocan. Nunca aprueba, asigna,
   * fija ni levanta vetos: solo cambia la obra, su artista y sus referencias.
   */
  async function catalogChange<T>(
    name: string,
    action: EventAction,
    payload: unknown,
    command: Command,
    target: { workId?: string; expectedVersion?: number },
    change: (
      catalog: CatalogService,
      before: Work | undefined,
    ) => Promise<{ work: Work; data: T; detail?: Record<string, unknown> }>,
  ) {
    return execute<T>(name, payload, command, async (tx) => {
      // El curador autónomo (`system`) solo da de alta obras nuevas; corregir y enriquecer son de Mati.
      if (tx.actor !== 'system' || name !== 'work-create') onlyMati(tx.actor);
      if (!tx.reason?.trim()) fail('INVALID', 'Un cambio de catálogo necesita motivo');
      let before: Work | undefined;
      if (target.workId) {
        before = await need<Work>(tx.uow, 'WORK', target.workId, 'la obra');
        if (before.mergedInto)
          fail('INVALID', `${before.id} está fusionada en ${before.mergedInto}`);
        checkWorkVersion(before, target.expectedVersion);
      }
      let result: Awaited<ReturnType<typeof change>>;
      try {
        result = await change(createCatalogService(catalogIn(tx.uow), { now }), before);
      } catch (error) {
        if (error instanceof CatalogInputError) fail('INVALID', error.message);
        throw error;
      }
      const { work, data, detail = {} } = result;
      if (target.workId && work.id !== target.workId) {
        fail('RULE_VIOLATION', 'Las fuentes identifican otra obra: revisarla o fusionar por CLI');
      }
      // El guardián de la obra queda condicionado: una asignación concurrente de esta obra choca
      // y la orden se recompone con sus fechas.
      await tx.uow.getRaw('WORKREF', work.id);
      const dates = (await entryList())
        .flatMap((e) => (e.workId === work.id && e.date && !visible(e.date) ? [e.date] : []))
        .sort();
      if (dates.length > MAX_ATOMIC_DATES) {
        fail('INVALID', `La obra ocupa ${dates.length} fechas: más de las que caben en una orden`);
      }
      const publication: Publication[] = [];
      for (const date of dates) {
        await guardOccupant(tx.uow, date);
        publication.push(await project(tx, date));
      }
      tx.event(action, {
        workId: work.id,
        ...(before && { before: { version: before.version } }),
        after: { version: work.version, ...detail },
      });
      return { data, publication };
    });
  }

  function checkWorkVersion(work: Work, expected: number | undefined) {
    if (expected !== undefined && work.version !== expected) {
      fail('VERSION_CONFLICT', `La obra está en la versión ${work.version}, no ${expected}`);
    }
  }

  const failuresOf = ({ failures }: Resolution) =>
    failures.map(({ source, step }) => ({ source, step }));

  const service = {
    /**
     * Alta de una obra. Las fuentes se consultan antes de la transacción y solo si la orden no
     * se registró ya; sin MusicBrainz la identidad queda provisional (falta enriquecer).
     */
    async createWork(input: SongInput, command: Command, resolve: Resolver) {
      const requestId = command.requestId ?? `req_${newId()}`;
      let resolution: Resolution | undefined;
      if (!(await store.get('REQ', requestId))) {
        if (await createCatalogService(catalog).findByTitleAndArtist(input.title, input.artist)) {
          fail('ALREADY_EXISTS', 'La obra ya existe en el catálogo');
        }
        resolution = await resolve(input);
      }
      return catalogChange(
        'work-create',
        'work-created',
        input,
        { ...command, requestId },
        {},
        async (catalogService) => {
          const resolved = resolution ?? fail('INVALID', 'La orden ya se registró con otro estado');
          const saved = await catalogService.save(resolved.draft, {
            failed: resolved.failures.map((f) => f.source),
          });
          if (saved.outcome !== 'created') {
            fail('ALREADY_EXISTS', `La obra ya existe en el catálogo (${saved.work.id})`);
          }
          return { work: saved.work, data: { work: saved.work, failures: failuresOf(resolved) } };
        },
      );
    },

    /** Corrección editorial de un campo: manda sobre las fuentes y no se pisa al enriquecer. */
    async correctWork(
      workId: string,
      expectedVersion: number,
      correction: Omit<Correction, 'reason'>,
      command: Command,
    ) {
      return catalogChange(
        'work-correct',
        'work-corrected',
        { workId, expectedVersion, ...correction },
        command,
        { workId, expectedVersion },
        async (catalogService) => {
          const work = await catalogService.correct(workId, {
            ...correction,
            reason: command.reason ?? '',
          });
          return { work, data: work, detail: { field: correction.field } };
        },
      );
    },

    /**
     * Vuelve a consultar MusicBrainz, ListenBrainz y Wikidata para una obra. La consulta va fuera
     * de la transacción; si la obra cambió mientras tanto, la versión esperada lo rechaza. Sin
     * MusicBrainz no se guarda nada; un fallo complementario no rebaja lo guardado.
     */
    async enrichWork(workId: string, expectedVersion: number, command: Command, resolve: Resolver) {
      const requestId = command.requestId ?? `req_${newId()}`;
      let resolution: Resolution | undefined;
      if (!(await store.get('REQ', requestId))) {
        const work =
          (await catalog.getWork(workId)) ?? fail('NOT_FOUND', `No existe la obra ${workId}`);
        if (work.mergedInto) fail('INVALID', `${work.id} está fusionada en ${work.mergedInto}`);
        checkWorkVersion(work, expectedVersion);
        const artist = work.artistIds[0] ? await catalog.getArtist(work.artistIds[0]) : null;
        resolution = await resolve(enrichmentInput(work, artist));
        if (
          resolution.failures.some((f) => f.source === 'musicbrainz' && IDENTITY_STEPS.has(f.step))
        ) {
          fail('PROVIDER_UNAVAILABLE', 'MusicBrainz no respondió: no se guardó nada');
        }
      }
      return catalogChange(
        'work-enrich',
        'work-enriched',
        { workId, expectedVersion },
        { ...command, requestId },
        { workId, expectedVersion },
        async (catalogService, before) => {
          const resolved = resolution ?? fail('INVALID', 'La orden ya se registró con otro estado');
          const saved = await catalogService.save(resolved.draft, {
            failed: resolved.failures.map((f) => f.source),
          });
          const changes = before ? changedFields(before, saved.work) : [];
          return {
            work: saved.work,
            data: {
              outcome: saved.outcome,
              changes,
              work: saved.work,
              failures: failuresOf(resolved),
            },
            detail: { outcome: saved.outcome, changes },
          };
        },
      );
    },

    async propose(
      input: {
        workId: string;
        recordingId?: string;
        notes?: Notes;
        rationale?: string;
        dateBound?: IsoDate;
      },
      command: Command = {},
    ) {
      // El identificador sale de la orden para que repetirla dé la misma entrada.
      const requestId = command.requestId ?? `req_${newId()}`;
      return execute<Entry>('propose', input, { ...command, requestId }, async (tx) => {
        const work = await need<Work>(tx.uow, 'WORK', input.workId, 'la obra');
        if (work.mergedInto) fail('INVALID', `${work.id} está fusionada en ${work.mergedInto}`);
        if (input.dateBound !== undefined && !isIsoDate(input.dateBound)) {
          fail('INVALID', 'dateBound no es una fecha');
        }
        const entry: Entry = {
          id: `ent_${newId()}`,
          workId: work.id,
          recordingId: input.recordingId ?? work.preferredRecordingId,
          state: 'candidate',
          revision: 1,
          notes: input.notes ?? {},
          ...(input.rationale !== undefined && { rationale: input.rationale }),
          ...(input.dateBound !== undefined && { dateBound: input.dateBound }),
          createdAt: stamp(),
        };
        const song = await songOf(tx.uow, entry);
        const evaluation = evaluate({
          candidate: candidateOf(song, entry),
          vetoed: vetoedBy(await vetoesOf(tx.uow, song)),
        });
        if (evaluation.review.length > 0) entry.state = 'review';
        await tx.uow.put('ENTRY', entry.id, entry);
        await touch(tx.uow, 'WORKREF', work.id);
        tx.event('proposed', { entryId: entry.id, workId: work.id, revision: 1, after: entry });
        return { data: entry, evaluation };
      });
    },

    async revise(
      entryId: string,
      changes: {
        recordingId?: string;
        notes?: Notes;
        rationale?: string;
        dateBound?: IsoDate;
        expectedRevision?: number;
        approve?: boolean;
      },
      command: Command = {},
    ) {
      return execute<Entry>('revise', { entryId, ...changes }, command, async (tx) => {
        const entry = await need<Entry>(tx.uow, 'ENTRY', entryId, 'la entrada');
        checkRevision(entry, changes.expectedRevision);
        if (entry.state === 'rejected') fail('RULE_VIOLATION', 'La propuesta fue rechazada');
        const before = structuredClone(entry);
        const newRecording =
          changes.recordingId !== undefined && changes.recordingId !== entry.recordingId;
        if (newRecording && entry.date) {
          fail('RULE_VIOLATION', 'Cambiar de grabación exige posponer la fecha y volver a asignar');
        }
        if (entry.date && visible(entry.date) && !changes.approve) {
          fail(
            'ALREADY_VISIBLE',
            'Una edición visible solo admite correcciones aprobadas en el acto',
          );
        }
        if (changes.dateBound !== undefined && !isIsoDate(changes.dateBound)) {
          fail('INVALID', 'dateBound no es una fecha');
        }
        if (newRecording) {
          entry.recordingId = changes.recordingId as string;
          delete entry.selection;
          delete entry.notesApproval;
        }
        if (changes.notes) {
          entry.notes = { ...entry.notes, ...changes.notes };
          // Notas nuevas: la atadura a una fecha es la que se declare ahora.
          if (changes.dateBound === undefined) delete entry.dateBound;
        }
        if (changes.dateBound !== undefined) entry.dateBound = changes.dateBound;
        if (changes.rationale !== undefined) entry.rationale = changes.rationale;
        entry.revision += 1;
        entry.state = 'candidate';
        await songOf(tx.uow, entry);
        await tx.uow.put('ENTRY', entry.id, entry);
        await touch(tx.uow, 'WORKREF', entry.workId);
        tx.event('revised', {
          entryId,
          workId: entry.workId,
          date: entry.date,
          revision: entry.revision,
          before,
          after: structuredClone(entry),
        });
        const approval = changes.approve ? await approveEntry(tx, entry, []) : undefined;
        if (entry.date && visible(entry.date) && (entry.state as string) !== 'approved') {
          fail('ALREADY_VISIBLE', 'La corrección deja la edición visible sin aprobación');
        }
        const publication = entry.date ? await syncAll(tx, [entry.date]) : [];
        return { data: entry, publication, ...approval };
      });
    },

    async approve(
      entryId: string,
      options: { accept?: string[]; expectedRevision?: number } = {},
      command: Command = {},
    ) {
      return execute<Entry>('approve', { entryId, ...options }, command, async (tx) => {
        const entry = await need<Entry>(tx.uow, 'ENTRY', entryId, 'la entrada');
        checkRevision(entry, options.expectedRevision);
        const approval = await approveEntry(tx, entry, options.accept ?? []);
        const publication = entry.date ? await syncAll(tx, [entry.date]) : [];
        return { data: entry, publication, ...approval };
      });
    },

    /** Rechazo puntual de esta propuesta: no veta la obra ni al artista. */
    async reject(entryId: string, command: Command = {}, expectedRevision?: number) {
      return execute<Entry>('reject', { entryId, expectedRevision }, command, async (tx) => {
        onlyMati(tx.actor);
        if (!command.reason?.trim()) fail('INVALID', 'Un rechazo necesita motivo');
        const entry = await need<Entry>(tx.uow, 'ENTRY', entryId, 'la entrada');
        checkRevision(entry, expectedRevision);
        if (entry.date) fail('RULE_VIOLATION', `Posponer o reemplazar antes ${entry.date}`);
        const before = entry.state;
        entry.state = 'rejected';
        delete entry.selection;
        delete entry.notesApproval;
        await tx.uow.put('ENTRY', entry.id, entry);
        tx.event('rejected', {
          entryId,
          workId: entry.workId,
          revision: entry.revision,
          before,
          after: 'rejected',
        });
        return { data: entry };
      });
    },

    /** Asigna, mueve o (con `replace`) sustituye la edición de una fecha. */
    async assign(
      date: IsoDate,
      entryId: string,
      options: {
        replace?: boolean;
        override?: boolean;
        /** E-1 y E-2 nombran su efeméride (`exception.ephemerisId`); la evidencia la arma el servicio. */
        exception?: EditorialException;
        /** Efeméride que usa la edición sin excepción (por ejemplo, la de una fecha reservada). */
        ephemerisId?: string;
        accept?: string[];
        /** Ocupante esperado de la fecha; `null`: debe estar vacía. Si difiere, conflicto. */
        expectedEntryId?: string | null;
        expectedVersion?: number;
        /** Informa de qué fecha y versión se pretende mover la entrada. */
        expectedSource?: { date: IsoDate; version: number };
        /** La entrada sale del banco de reserva en la misma transacción. */
        fromBank?: boolean;
        /** Metadatos de la sustitución automática, no disponibles en las entradas de la API. */
        contingency?: { step: 2 | 3; causes: readonly string[] };
      } = {},
      command: Command = {},
    ): Promise<Outcome<Day>> {
      if (!isIsoDate(date) || date < publicationStart) {
        fail('INVALID', `La fecha debe ser igual o posterior a ${publicationStart}`);
      }
      const { contingency } = options;
      let datesToProtect: IsoDate[] = [];
      let verifyProtection: (() => void) | undefined;
      let verifyEphemerisProtection: (() => void) | undefined;
      return execute<Day>(
        'assign',
        { date, entryId, ...options },
        command,
        async (tx) => {
          const { uow, actor, requestId } = tx;
          const warnings: string[] = [];
          await checkDayVersion(uow, date, options.expectedVersion);
          const entry = await need<Entry>(uow, 'ENTRY', entryId, 'la entrada');
          if (contingency) {
            if (actor !== 'system') fail('INVALID', 'La contingencia requiere al sistema');
            verifyUnpublished([date]);
            // La versión de ENTRY se condiciona en la escritura y se relee ante conflicto.
            if (entry.date) fail('VERSION_CONFLICT', `${entryId} ya está asignada`);
            if (!(await uow.get('CONFIG', EDITORIAL_MARKER.date)))
              fail('RULE_VIOLATION', 'El modelo editorial no está activo');
            if (
              contingency.causes.length === 1 &&
              contingency.causes[0] === 'spotify-no-disponible'
            ) {
              const { pending } = await pendingOf(uow, date);
              if (!pending.includes('spotify-no-disponible'))
                fail('VERSION_CONFLICT', `${date} ya no tiene indisponibilidad confirmada`);
            }
          }
          const day = (await uow.get<Day>('DAY', date)) ?? {
            date,
            pinned: false,
            acceptedReviews: [],
          };
          if (
            options.expectedEntryId !== undefined &&
            (day.entryId ?? null) !== options.expectedEntryId
          ) {
            fail(
              'VERSION_CONFLICT',
              `${date} la ocupa ${day.entryId ?? 'ninguna entrada'}, no ${options.expectedEntryId ?? 'ninguna'}`,
            );
          }
          if (options.fromBank) {
            const bank = (await uow.get<{ entryIds?: string[] }>('BANK', 'current')) ?? {};
            const ids = bank.entryIds ?? [];
            if (!ids.includes(entryId)) {
              fail('VERSION_CONFLICT', `${entryId} ya no está en el banco de reserva`);
            }
            await uow.put('BANK', 'current', {
              ...bank,
              entryIds: ids.filter((id) => id !== entryId),
            });
          }
          await guardRecording(uow, entry.recordingId);
          await guardOccupant(uow, date);
          if (entry.date) await guardOccupant(uow, entry.date);
          const current = await uow.getRaw('TRACK', date);
          const source = entry.date !== date ? entry.date : undefined;
          const expectedSource = options.expectedSource;
          if (tx.principal && source !== expectedSource?.date) {
            fail('VERSION_CONFLICT', `${entryId} está en ${source ?? 'ninguna fecha de origen'}`);
          }
          if (source && expectedSource) await checkDayVersion(uow, source, expectedSource.version);
          const replacedId = day.entryId !== entryId ? day.entryId : undefined;
          datesToProtect = day.entryId !== entryId && current ? [date] : [];
          verifyUnpublished(datesToProtect);
          if (day.entryId !== entryId) {
            if (day.pinned && (!options.override || actor !== 'mati')) {
              fail('PINNED', `${date} está fijada`);
            }
            if (replacedId && !options.replace) fail('DATE_TAKEN', `${date} ya tiene edición`);
          }
          let sourceDay: Day | undefined;
          if (source) {
            if (await uow.getRaw('TRACK', source)) datesToProtect.push(source);
            verifyUnpublished(datesToProtect);
            sourceDay = await need<Day>(uow, 'DAY', source, 'la fecha');
            if (sourceDay.pinned && (!options.override || actor !== 'mati')) {
              fail('PINNED', `${source} está fijada`);
            }
          }

          verifyProtection = await administrativeProtection(
            tx,
            [...(day.entryId !== entryId ? [date] : []), ...(source ? [source] : [])],
            options.override,
          );
          const song = await songOf(uow, entry);
          const vetoes = await vetoesOf(uow, song);
          const approvals = approvalsOf(entry, song, vetoes);
          if (approvals.status !== 'approved' && approvals.status !== 'vetoed') {
            fail(
              'RULE_VIOLATION',
              `D-5 la propuesta no está aprobada (${approvals.status}; selección ${approvals.selection ? 'sí' : 'no'}, notas ${approvals.notes ? 'sí' : 'no'})`,
            );
          }
          const candidate = candidateOf(song, entry);
          // Guardianes antes de listar: si algo cambia entre la lectura y la escritura, choca.
          await guardArtist(uow, candidate.artistId, {
            add: date,
            remove: source ? [source] : [],
          });
          await touch(uow, 'GUARD', `title#${candidate.titleKey}`);
          await touch(uow, 'WORKREF', entry.workId);

          // La primera asignación activa el modelo en su misma transacción: si falla, las cargas
          // antiguas siguen habilitadas. Se lee antes de listar para chocar con un alta simultánea.
          if (!(await uow.get('CONFIG', EDITORIAL_MARKER.date))) {
            await uow.get('CONFIG', LEGACY_WRITES.date);
            await uow.put('CONFIG', EDITORIAL_MARKER.date, { activatedAt: stamp() });
          }

          const excluded = { entryId, dates: replacedId ? [date] : [] };
          const { others, unadopted } = await neighbours(date, excluded, {
            extras: day.entryId !== entryId,
          });
          const same = day.entryId === entryId;
          const used = await ephemerisFor(tx, date, options, {
            artistId: candidate.artistId,
            workId: entry.workId,
          });
          verifyEphemerisProtection = used.verify;
          const exception = used.exception ?? (same ? day.exception : undefined);
          if (!used.exception && same && exception) {
            await recheckStoredException(tx, date, exception, {
              artistId: candidate.artistId,
              workId: entry.workId,
            });
          }
          const ephemerisId = used.ephemerisId ?? (same ? day.ephemerisId : undefined);
          const accepted = [
            ...new Set([
              ...(entry.selection?.acceptedReviews ?? []),
              ...(day.entryId === entryId ? day.acceptedReviews : []),
              ...(options.accept ?? []),
            ]),
          ].sort();
          const evaluation = evaluate({
            candidate,
            date,
            others,
            unadopted,
            vetoed: vetoedBy(vetoes),
            exception,
            actor,
            accepted,
          });
          enforce(evaluation);

          let replaced: Entry | undefined;
          if (replacedId) {
            replaced = await need<Entry>(uow, 'ENTRY', replacedId, 'la entrada');
            const sameClaim = replaced.workId === entry.workId;
            await release(tx, replaced, date, { keepClaim: sameClaim });
            await uow.put('ENTRY', replaced.id, replaced);
            // El guardián del artista puede ser el mismo: la fecha vuelve a quedar ocupada.
            await guardArtist(uow, candidate.artistId, { add: date });
          }
          const claim = await uow.get<Claim>('CLAIM', claimKey(date, entry.workId));
          // El reclamo de una extraordinaria no tiene entrada: nunca es de esta asignación.
          const extraClaim =
            (claim as (Claim & { extraId?: string }) | null)?.extraId !== undefined;
          if (
            claim &&
            (extraClaim || (claim.entryId !== entryId && claim.entryId !== replacedId))
          ) {
            fail('RULE_VIOLATION', `D-1 la obra ya ocupa ${claim.date}`);
          }
          if (source && claimKey(source, entry.workId) !== claimKey(date, entry.workId)) {
            await uow.delete('CLAIM', claimKey(source, entry.workId));
          }
          await uow.put('CLAIM', claimKey(date, entry.workId), { date, entryId });
          if (source && sourceDay) {
            await uow.put('DAY', source, { date: source, pinned: false, acceptedReviews: [] });
          }
          const next: Day = {
            date,
            entryId,
            pinned: day.pinned || (sourceDay?.pinned ?? false),
            ...(evaluation.exceptionsUsed[0] && { exception: evaluation.exceptionsUsed[0] }),
            acceptedReviews: accepted,
            ...(ephemerisId && { ephemerisId }),
          };
          await uow.put('DAY', date, next);
          const reservedFor = day.entryId ? [] : (day.reservedFor ?? []);
          // Programar una canción en una fecha reservada la libera, con su rastro: también las
          // reservas de las otras efemérides cuando la edición usa una de ellas.
          const released = reservedFor.filter((id) => id !== ephemerisId);
          if (released.length > 0) {
            tx.event('reservation-released', {
              date,
              ...(released.length === 1 && { ephemerisId: released[0] }),
              before: { reservedFor },
              after: { entryId, cause: 'assigned', released },
            });
            warnings.push(`Se liberó la reserva de ${date} (${released.join(', ')})`);
          }
          entry.date = date;
          await uow.put('ENTRY', entry.id, entry);
          tx.event(replaced ? 'replaced' : source ? 'moved' : 'assigned', {
            date,
            entryId,
            workId: entry.workId,
            artistId: candidate.artistId,
            revision: entry.revision,
            ...(ephemerisId && { ephemerisId }),
            ...(evaluation.exceptionsUsed[0] && { exception: evaluation.exceptionsUsed[0] }),
            before: { entryId: replacedId, date: source },
            after: { entryId, date },
          });
          const publication = await syncAll(tx, source ? [source, date] : [date]);
          if (contingency) {
            if (!publication[0]?.published || publication[0].pending.length > 0)
              fail('RULE_VIOLATION', 'La candidata ya no se puede publicar');
            const detail = {
              step: contingency.step,
              to: entryId,
              ...(replacedId && { from: replacedId }),
              causes: contingency.causes.join(',').slice(0, 200) || 'sin-edicion',
            };
            const at = stamp();
            const applied = openAlert(
              {
                kind: 'contingency-applied',
                key: `contingency-applied#${date}#${requestId}`,
                level: 'operational',
                summary: `${date}: contingencia paso ${contingency.step} (${replacedId ?? 'hueco'} → ${entryId})`,
                date,
                detail,
              },
              at,
            );
            const changed = openAlert(
              {
                kind: 'x-post-changed',
                key: `x-post-changed#${date}#${requestId}`,
                level: 'operational',
                summary: `${date}: cambió la edición; revisar el texto de X de ${entryId}`,
                date,
                detail,
              },
              at,
            );
            await uow.put(ALERT_PARTITION, applied.key, applied);
            await uow.put(ALERT_PARTITION, changed.key, changed);
          }
          return { data: next, evaluation, publication, warnings };
        },
        () => {
          verifyUnpublished(contingency ? [date] : datesToProtect);
          verifyProtection?.();
          verifyEphemerisProtection?.();
        },
      );
    },

    /**
     * Crea una extraordinaria por pedido explícito de Mati (D-12). Valida las mismas reglas que la
     * asignación, reclama la obra en el año y guarda la proyección completa en una transacción con
     * historial e idempotencia. No toca días, proyecciones ordinarias, banco, fijadas ni la semana
     * protegida: la programación ordinaria no cambia.
     */
    async requestExtra(input: ExtraRequest, command: Command = {}): Promise<Outcome<ExtraEdition>> {
      const text = (value: unknown, max = 100) =>
        typeof value === 'string' && value.trim() !== '' && value.length <= max;
      const optional = (value: unknown) => value === undefined || text(value);
      const { date, publishAt, workId, recordingId, notes } = input;
      if (!isIsoDate(date) || date < publicationStart) {
        fail('INVALID', `La fecha debe ser igual o posterior a ${publicationStart}`);
      }
      if (typeof publishAt !== 'string' || !isInstant(publishAt)) {
        fail('INVALID', 'publishAt debe ser un instante UTC (AAAA-MM-DDTHH:MM:SSZ)');
      }
      if (!isWithinPublishWindow(date, publishAt)) {
        const { from, to } = publishWindow(date);
        fail('INVALID', `publishAt debe estar entre ${from} y antes de ${to}`);
      }
      if (!text(workId) || !optional(recordingId)) fail('INVALID', 'Obra o grabación no válidas');
      for (const field of ['ephemerisId', 'guideVersion', 'promptVersion'] as const) {
        if (!optional(input[field])) fail('INVALID', `${field} no válido`);
      }
      if (
        input.accept !== undefined &&
        (!Array.isArray(input.accept) || !input.accept.every((a) => text(a, 200)))
      ) {
        fail('INVALID', 'accept debe ser una lista de códigos de revisión');
      }
      if (
        input.exception !== undefined &&
        (typeof input.exception.kind !== 'string' || typeof input.exception.reason !== 'string')
      ) {
        fail('INVALID', 'La excepción necesita tipo y motivo');
      }
      // Política §4: la extra solo se saltea la ventana de 20 días por decisión de Mati, y las
      // efemérides y noticias (E-1, E-2) nunca generan una extraordinaria.
      if (input.exception !== undefined && input.exception.kind !== 'E-3') {
        fail('INVALID', 'Una extraordinaria solo admite la excepción E-3 (decisión de Mati)');
      }
      const noteProblems = (['es', 'en'] as const).flatMap((language) => {
        const note: unknown = notes?.[language];
        if (typeof note !== 'string' || note.trim() === '') return [`falta la nota en ${language}`];
        return findDescriptionIssues(note).map((issue) => `nota ${language}: ${issue}`);
      });
      if (noteProblems.length > 0) fail('INVALID', noteProblems.join('; '));
      if (!command.reason?.trim()) {
        fail('INVALID', 'D-12 la extraordinaria necesita el motivo de la solicitud');
      }

      return execute<ExtraEdition>('extra', input, command, async (tx) => {
        const { uow, actor } = tx;
        if (!(await uow.get('CONFIG', EDITORIAL_MARKER.date)))
          fail('RULE_VIOLATION', 'El modelo editorial no está activo');
        const work = await need<Work>(uow, 'WORK', workId, 'la obra');
        if (work.mergedInto) fail('INVALID', `${work.id} está fusionada en ${work.mergedInto}`);
        const chosen = recordingId ?? work.preferredRecordingId;
        const song =
          (await loadSong(catalog, work, chosen)) ??
          fail('NOT_FOUND', `La obra no tiene la grabación ${chosen}`);
        const vetoes = await vetoesOf(uow, song);
        const link = await uow.get<LinkWithAvailability>('LINK', `spotify#${chosen}`);
        const candidate = candidateOf(song);
        const claim = claimKey(date, work.id);

        // Guardianes antes de listar: una asignación o extra simultánea del mismo artista, título,
        // obra o grabación choca en la transacción y se reevalúa.
        await touch(uow, 'ARTIST', `art#${candidate.artistId}`, { dates: [] });
        await touch(uow, 'GUARD', `title#${candidate.titleKey}`);
        await touch(uow, 'WORKREF', work.id);
        await guardRecording(uow, chosen);
        const claimed = await uow.get<Partial<Claim> & { extraId?: string }>('CLAIM', claim);

        const { others, unadopted } = await neighbours(date, { entryId: '', dates: [] });
        const accepted = [...new Set(input.accept ?? [])].sort();
        const evaluation = evaluate({
          candidate,
          date,
          others,
          unadopted,
          vetoed: vetoedBy(vetoes),
          exception: input.exception,
          actor,
          accepted,
          extra: { reason: tx.reason },
        });
        const block = (rule: string, code: string, message: string) => {
          const result = { rule, outcome: 'block' as const, code, message };
          evaluation.evaluated.push(result);
          evaluation.blocking.push(result);
        };
        // El reclamo es la verdad ante una carrera que el listado todavía no ve.
        if (claimed && !evaluation.blocking.some((r) => r.code === 'work-repeat')) {
          block(
            'D-1',
            'work-repeat',
            `la obra ya ocupa ${claimed.date ?? 'otra fecha'} en ${date.slice(0, 4)}`,
          );
        }
        if (!link) block('publication', 'link', 'sin enlace de reproducción para la grabación');
        else if (availabilityOf(link) === 'unavailable')
          block('publication', 'link-unavailable', 'la pista está confirmada como no disponible');
        enforce(evaluation);

        const album = candidate.album as string;
        const year = candidate.year as number;
        const id = `ext_${createHash('sha256').update(tx.requestId).digest('base64url').slice(0, 12)}`;
        if (!EXTRA_ID_PATTERN.test(id))
          fail('INVALID', 'Identificador de extraordinaria no válido');
        const exception = evaluation.exceptionsUsed[0];
        const eventId = tx.event('extra-created', {
          date,
          workId: work.id,
          artistId: candidate.artistId,
          ...(exception && { exception }),
          after: { key: extraKey(date, id), publishAt, recordingId: chosen },
        });
        const at = stamp();
        const extra: ExtraEdition = {
          pk: EXTRA_PARTITION,
          date: extraKey(date, id),
          version: 1,
          id,
          editionDate: date,
          publishAt: new Date(publishAt).toISOString(),
          title: song.work.title.value,
          artist: song.recording.credit,
          album,
          releaseYear: year,
          description: notes.es,
          descriptionEn: notes.en,
          createdAt: at,
          workId: work.id,
          recordingId: chosen,
          artistId: candidate.artistId,
          approvedAt: at,
          rulesVersion: evaluation.rulesVersion,
          ...(input.guideVersion !== undefined && { guideVersion: input.guideVersion }),
          ...(input.promptVersion !== undefined && { promptVersion: input.promptVersion }),
          ...(input.ephemerisId !== undefined && { ephemerisId: input.ephemerisId }),
          request: {
            reason: tx.reason as string,
            actor: 'mati',
            ...(tx.principal && { principal: tx.principal }),
            requestId: tx.requestId,
            eventId,
            ...(exception && { exception }),
            acceptedReviews: accepted,
          },
        };
        if (await uow.getRaw(EXTRA_PARTITION, extra.date))
          fail('ALREADY_EXISTS', `La extraordinaria ${extra.date} ya existe`);
        await uow.putRaw(extra as never);
        await uow.put('CLAIM', claim, { date, extraId: id });
        return { data: extra, evaluation };
      });
    },

    /** Reconcilia disponibilidad confirmada de la misma edición antes de su publicación. */
    async reconcileAvailability(
      date: IsoDate,
      expectedEntryId: string,
      status: 'ok' | 'unavailable',
    ) {
      if (visible(date) || Boolean(await store.get('TRACK', date)) === (status === 'ok')) return;
      const current = await store.get('DAY', date);
      if ((current?.data as Day | undefined)?.entryId !== expectedEntryId) return;
      // La lectura de DAY/ENTRY/LINK se condiciona; el enlace ya pudo cambiar.
      const entry = (await store.get('ENTRY', expectedEntryId))?.data as Entry | undefined;
      if (!entry) return;
      const link = await store.get('LINK', `spotify#${entry.recordingId}`);
      if (!link || availabilityOf(link.data as Link) !== status) return;
      const requestId = `availability_${createHash('sha256')
        .update(canonical([date, expectedEntryId, current?.version, link.version, status]))
        .digest('base64url')}`;
      return execute(
        'reconcileAvailability',
        { date, expectedEntryId, status },
        { actor: 'system', requestId },
        async (tx) => {
          const { uow } = tx;
          verifyUnpublished([date]);
          if (!(await uow.get('CONFIG', EDITORIAL_MARKER.date))) return { data: false };
          if ((await uow.get<Day>('DAY', date))?.entryId !== expectedEntryId)
            return { data: false };
          const assigned = await need<Entry>(uow, 'ENTRY', expectedEntryId, 'la entrada');
          await guardRecording(uow, assigned.recordingId);
          if (
            availabilityOf(await uow.get<Link>('LINK', `spotify#${assigned.recordingId}`)) !==
            status
          )
            return { data: false };
          const projected = await uow.getRaw('TRACK', date);
          if (status === 'ok' ? projected !== null : !projected?.workId) return { data: false };
          const result = await project(tx, date);
          return { data: result.published === (status === 'ok') };
        },
        () => verifyUnpublished([date]),
      );
    },

    /** Saca la edición de la fecha sin valoración negativa: vuelve a candidata. */
    async postpone(
      date: IsoDate,
      options: { override?: boolean; expectedEntryId?: string; expectedVersion?: number } = {},
      command: Command = {},
    ) {
      let hadProjection = false;
      let verifyProtection: (() => void) | undefined;
      return execute<Entry>(
        'postpone',
        { date, ...options },
        command,
        async (tx) => {
          const day = await need<Day>(tx.uow, 'DAY', date, 'la fecha');
          const entryId = day.entryId ?? fail('NOT_FOUND', `${date} no tiene edición`);
          await checkDayVersion(tx.uow, date, options.expectedVersion);
          checkOccupant(day, options.expectedEntryId);
          await guardOccupant(tx.uow, date);
          hadProjection = Boolean(await tx.uow.getRaw('TRACK', date));
          if (hadProjection) verifyUnpublished([date]);
          if (day.pinned && (!options.override || tx.actor !== 'mati')) {
            fail('PINNED', `${date} está fijada`);
          }
          verifyProtection = await administrativeProtection(tx, [date], options.override);
          const entry = await need<Entry>(tx.uow, 'ENTRY', entryId, 'la entrada');
          await release(tx, entry, date);
          entry.state = 'candidate';
          delete entry.selection;
          delete entry.notesApproval;
          await tx.uow.put('ENTRY', entry.id, entry);
          await tx.uow.put('DAY', date, { date, pinned: day.pinned, acceptedReviews: [] });
          tx.event('postponed', { date, entryId, workId: entry.workId, before: { date } });
          const publication = await syncAll(tx, [date]);
          return { data: entry, publication };
        },
        () => {
          if (hadProjection) verifyUnpublished([date]);
          verifyProtection?.();
        },
      );
    },

    async setPinned(
      date: IsoDate,
      pinned: boolean,
      command: Command = {},
      options: { expectedEntryId?: string; expectedVersion?: number } = {},
    ) {
      return execute<Day>(pinned ? 'pin' : 'unpin', { date, ...options }, command, async (tx) => {
        onlyMati(tx.actor);
        const day = await need<Day>(tx.uow, 'DAY', date, 'la fecha');
        await checkDayVersion(tx.uow, date, options.expectedVersion);
        checkOccupant(day, options.expectedEntryId);
        if (pinned && !day.entryId) fail('INVALID', `${date} no tiene edición que fijar`);
        const next = { ...day, pinned };
        await tx.uow.put('DAY', date, next);
        tx.event(pinned ? 'pinned' : 'unpinned', {
          date,
          entryId: day.entryId,
          before: day.pinned,
          after: pinned,
        });
        return { data: next };
      });
    },

    /**
     * Reserva una fecha para una efeméride P1 verificada que ocurre ese día (política 1.2 §5). Una
     * reserva no es una canción aprobada: no proyecta nada público, no reclama obras, no cambia la
     * numeración ni el banco, y nunca desplaza una edición, una fijada ni una fecha protegida o
     * visible. Varias efemérides de una fecha comparten la reserva, sin elegir entre ellas.
     */
    async reserveDate(
      date: IsoDate,
      ephemerisId: string,
      options: { expectedVersion?: number } = {},
      command: Command = {},
    ): Promise<Outcome<Day>> {
      if (!isIsoDate(date) || date < publicationStart) {
        fail('INVALID', `La fecha debe ser igual o posterior a ${publicationStart}`);
      }
      let verify: (() => void) | undefined;
      return execute<Day>(
        'reserve',
        { date, ephemerisId, ...options },
        command,
        async (tx) => {
          const { uow } = tx;
          await checkDayVersion(uow, date, options.expectedVersion);
          const day = (await uow.get<Day>('DAY', date)) ?? {
            date,
            pinned: false,
            acceptedReviews: [],
          };
          const eph =
            (await readEphemeris(uow, ephemerisId)) ??
            fail('NOT_FOUND', `No existe la efeméride ${ephemerisId}`);
          const problems = reservationProblems(eph, date);
          if (problems.length > 0) {
            fail('RULE_VIOLATION', `La efeméride ${eph.id} ${describeProblems(problems)}`);
          }
          // Una fecha fijada no se reserva aunque se haya aplazado su canción.
          if (day.pinned) fail('PINNED', `${date} está fijada`);
          if (day.entryId) fail('DATE_TAKEN', `${date} ya tiene edición`);
          const current = day.reservedFor ?? [];
          if (current.includes(eph.id)) return { data: day };
          verify = await ephemerisProtection(uow, date);
          // La obra queda referenciada: una fusión de catálogo choca con la reserva, no la rompe.
          for (const workId of eph.entities.workIds) await touch(uow, 'WORKREF', workId);
          const next: Day = {
            ...day,
            reservedFor: [...current, eph.id].sort(),
            reservation: day.reservation ?? {
              at: stamp(),
              actor: tx.actor,
              ...(tx.principal && { principal: tx.principal }),
            },
          };
          await uow.put('DAY', date, next);
          tx.event('reserved', {
            date,
            ephemerisId: eph.id,
            before: { reservedFor: current },
            after: { reservedFor: next.reservedFor },
          });
          return { data: next };
        },
        () => verify?.(),
      );
    },

    /**
     * Libera la reserva de una fecha (sin `expectedEphemerisId`, entera). Liberar no toca
     * canciones ni proyecciones: una fecha reservada nunca tiene edición.
     */
    async releaseReservation(
      date: IsoDate,
      options: { expectedVersion?: number; expectedEphemerisId?: string; cause?: string } = {},
      command: Command = {},
    ): Promise<Outcome<Day>> {
      if (!isIsoDate(date)) fail('INVALID', 'Fecha no válida');
      return execute<Day>('release-reservation', { date, ...options }, command, async (tx) => {
        const { uow } = tx;
        await checkDayVersion(uow, date, options.expectedVersion);
        const day =
          (await uow.get<Day>('DAY', date)) ?? fail('NOT_FOUND', `${date} no tiene reserva`);
        const current = day.entryId ? [] : (day.reservedFor ?? []);
        if (current.length === 0) fail('NOT_FOUND', `${date} no tiene reserva`);
        const { expectedEphemerisId: only } = options;
        if (only !== undefined && !current.includes(only)) {
          fail('VERSION_CONFLICT', `${date} no está reservada para ${only}`);
        }
        if (options.cause === 'invalidated' && only !== undefined) {
          // Liberación automática: se relee la efeméride en la misma transacción (condicionada por
          // versión). Si Mati la volvió a verificar después de la lectura del tick, su decisión gana.
          const eph = await readEphemeris(uow, only);
          if (eph && reservationProblems(eph, date).length === 0) {
            fail(
              'VERSION_CONFLICT',
              `La efeméride ${only} vuelve a respaldar la reserva de ${date}`,
            );
          }
        }
        const remaining = only === undefined ? [] : current.filter((id) => id !== only);
        const next: Day = { ...day, reservedFor: remaining };
        if (remaining.length === 0) {
          delete next.reservedFor;
          delete next.reservation;
        }
        await uow.put('DAY', date, next);
        tx.event('reservation-released', {
          date,
          ...(only !== undefined && { ephemerisId: only }),
          before: { reservedFor: current },
          after: { reservedFor: remaining, ...(options.cause && { cause: options.cause }) },
        });
        return { data: next };
      });
    },

    /** Fechas reservadas del tramo, con el estado de cada efeméride que las sostiene. */
    async listReservations({ from, to }: { from: IsoDate; to: IsoDate }) {
      if (!isIsoDate(from) || !isIsoDate(to) || from > to || addDays(from, 92) < to) {
        fail('INVALID', 'Rango no válido (hasta 92 días)');
      }
      const uow = new UnitOfWork(store);
      const days = (await store.list('DAY', { from, to }))
        .map((item) => ({ day: item.data as Day, version: item.version ?? 0 }))
        .filter(({ day }) => !day.entryId && (day.reservedFor?.length ?? 0) > 0);
      return Promise.all(
        days.map(async ({ day, version }) => ({
          date: day.date,
          version,
          reservedFor: day.reservedFor ?? [],
          ...(day.reservation && { reservation: day.reservation }),
          ephemerides: await Promise.all(
            (day.reservedFor ?? []).map(async (id) => {
              const eph = await readEphemeris(uow, id);
              if (!eph) return { id, problems: ['missing'] };
              return {
                id,
                label: eph.label,
                kind: eph.kind,
                status: eph.status,
                problems: reservationProblems(eph, day.date) as string[],
              };
            }),
          ),
        })),
      );
    },

    async setVeto(scope: Veto['scope'], targetId: string, active: boolean, command: Command = {}) {
      const name = active ? 'veto' : 'unveto';
      const outcome = await execute<Veto>(name, { scope, targetId }, command, async (tx) => {
        onlyMati(tx.actor);
        const reason = command.reason?.trim();
        if (!reason) fail('INVALID', 'Un veto o su revocación necesita motivo');
        if (scope === 'work') {
          const work = await need<Work>(tx.uow, 'WORK', targetId, 'la obra');
          if (work.mergedInto) fail('INVALID', `Vetar la obra vigente ${work.mergedInto}`);
        } else if (!(await catalog.getArtist(targetId))) {
          fail('NOT_FOUND', `No existe el artista ${targetId}`);
        }
        const key = `${scope}#${targetId}`;
        const current = await tx.uow.get<Veto>('VETO', key);
        if (!active && !current?.active) fail('NOT_FOUND', 'No hay un veto vigente');
        const veto: Veto = active
          ? { scope, targetId, active, reason: reason as string, createdAt: stamp() }
          : { ...(current as Veto), active, revokedAt: stamp() };
        // Una revocación anterior sigue invalidando las aprobaciones previas a ella.
        if (active && current?.revokedAt) veto.revokedAt = current.revokedAt;
        await tx.uow.put('VETO', key, veto);
        if (scope === 'work') await touch(tx.uow, 'WORKREF', targetId);
        else await guardArtist(tx.uow, targetId);
        tx.event(active ? 'vetoed' : 'veto-revoked', {
          ...(scope === 'work' ? { workId: targetId } : { artistId: targetId }),
          before: current?.active ?? false,
          after: active,
        });

        const warnings: string[] = [];
        const dates: IsoDate[] = [];
        for (const entry of await entryList()) {
          if (!entry.date) continue;
          if (scope === 'work' && entry.workId !== targetId) continue;
          if (scope === 'artist') {
            const work = await catalog.getWork(entry.workId);
            const recording = work?.recordings.find((r) => r.id === entry.recordingId);
            if (recording?.artistId !== targetId) continue;
          }
          if (visible(entry.date)) warnings.push(`${entry.date} ya es visible: no se retira`);
          else {
            dates.push(entry.date);
            if (active) warnings.push(`${entry.date} queda comprometida`);
            else warnings.push(`${entry.date} necesita una nueva aprobación`);
          }
        }
        const deferred = dates.length > MAX_ATOMIC_DATES;
        const publication = deferred ? [] : await syncAll(tx, dates.sort());
        return { data: veto, publication, warnings };
      });
      if (!command.dryRun && outcome.warnings.length > MAX_ATOMIC_DATES) {
        const synced = await service
          .revalidate(command)
          .catch((error: unknown) =>
            fail(
              'INVALID',
              `El veto quedó guardado, pero falta retirar fechas: ejecutar revalidate. ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        return { ...outcome, publication: synced.publication ?? [] };
      }
      return outcome;
    },

    async linkVersion(recordingId: string): Promise<number> {
      return (await store.get('LINK', `spotify#${recordingId}`))?.version ?? 0;
    },

    /**
     * Identificación propia de una grabación para reproducirla bajo demanda (política de cero
     * persistencia de Spotify): `verified` o `accepted` con las objeciones que Mati tolera. Nunca
     * recibe ni guarda IDs, URI ni URL de Spotify. Cambiarla reinicia la disponibilidad guardada.
     */
    async link(
      recordingId: string,
      identification: LinkIdentification,
      command: Command = {},
      options: {
        /** Con `reason`, permite cambiar la identificación de una grabación de una fecha visible. */
        override?: boolean;
        work?: { id: string; expectedVersion: number; expectedLinkVersion: number };
      } = {},
    ) {
      const parsed = parseIdentification(identification);
      if (!parsed.ok) fail('INVALID', parsed.error);
      const requested = (parsed as Extract<typeof parsed, { ok: true }>).value;
      return execute<Link>(
        'link',
        {
          recordingId,
          ...requested,
          ...(options.work && { work: options.work }),
          ...(options.override && { override: true }),
        },
        command,
        async (tx) => {
          // `system` solo registra la identificación verificada, sin tolerancias.
          if (tx.actor !== 'system' || requested.identification !== 'verified') onlyMati(tx.actor);
          if (options.work) {
            const work = await need<Work>(tx.uow, 'WORK', options.work.id, 'la obra');
            if (work.version !== options.work.expectedVersion) {
              fail(
                'VERSION_CONFLICT',
                `La obra está en la versión ${work.version}, no ${options.work.expectedVersion}`,
              );
            }
            if (
              work.mergedInto ||
              !work.recordings.some((recording) => recording.id === recordingId)
            )
              fail('NOT_FOUND', `La obra no contiene la grabación ${recordingId}`);
          } else if (
            !(await catalog.listWorks()).some(
              (w) => !w.mergedInto && w.recordings.some((r) => r.id === recordingId),
            )
          )
            fail('NOT_FOUND', `No existe la grabación ${recordingId}`);
          await guardRecording(tx.uow, recordingId);
          const key = `spotify#${recordingId}`;
          if (options.work) {
            const version = (await tx.uow.getRaw('LINK', key))?.version ?? 0;
            if (version !== options.work.expectedLinkVersion) {
              fail(
                'VERSION_CONFLICT',
                `El enlace está en la versión ${version}, no ${options.work.expectedLinkVersion}`,
              );
            }
          }
          const dates = (await entryList())
            .flatMap((e) => (e.recordingId === recordingId && e.date ? [e.date] : []))
            .sort();
          // Las tolerancias cambian qué pista se resuelve: una fecha visible exige override y motivo.
          const published = dates.find(visible);
          if (published && !(options.override && command.reason?.trim()))
            fail(
              'ALREADY_VISIBLE',
              `${published} ya es visible: cambiar su identificación exige --override y --reason`,
            );
          // Del ítem anterior solo se lee la identificación (un legado puede traer trackId/url).
          const before = await tx.uow.get<LinkWithAvailability>('LINK', key);
          const previous = before ? identificationOf(before) : undefined;
          const keepsAvailability =
            before?.identification !== undefined && sameIdentification(previous, requested);
          const link: LinkWithAvailability = {
            identification: requested.identification,
            ...(requested.tolerate && { tolerate: requested.tolerate }),
            linkedAt: stamp(),
            // La misma identificación conserva su comprobación; otra la reinicia.
            ...(keepsAvailability && before?.availability && { availability: before.availability }),
          };
          await tx.uow.put('LINK', key, link);
          tx.event('linked', {
            workId: options.work?.id,
            before: previous && {
              identification: previous.identification,
              tolerate: previous.tolerate ?? [],
            },
            after: { identification: requested.identification, tolerate: requested.tolerate ?? [] },
          });
          return { data: link, publication: await syncAll(tx, dates) };
        },
      );
    },

    /**
     * Reproyecta las fechas asignadas que todavía no se ven, con los datos actuales del catálogo:
     * una corrección que vence una aprobación retira la publicación programada. Va una
     * transacción por fecha (cabe cualquier calendario) y un fallo no detiene a las demás.
     */
    async revalidate({ dryRun = false, actor, reason }: Command = {}): Promise<Outcome<IsoDate[]>> {
      const dates = (await entryList())
        .flatMap((e) => (e.date && !visible(e.date) ? [e.date] : []))
        .sort();
      const order: Command = { dryRun, ...(actor && { actor }), ...(reason && { reason }) };
      const publication: Publication[] = [];
      const warnings: string[] = [];
      const failed: string[] = [];
      for (const date of dates) {
        try {
          const outcome = await execute<null>('revalidate', { date }, order, async (tx) => {
            await guardOccupant(tx.uow, date);
            return { data: null, publication: [await project(tx, date)] };
          });
          for (const result of outcome.publication ?? []) {
            publication.push(result);
            if (!result.published) {
              warnings.push(`${date} fuera de la proyección: ${result.pending.join(', ')}`);
            }
          }
        } catch (error) {
          failed.push(`${date}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (failed.length > 0) fail('INVALID', `No se pudo revalidar ${failed.join('; ')}`);
      return {
        data: dates,
        publication,
        warnings,
        requestId: `req_${newId()}`,
        dryRun,
        replayed: false,
      };
    },

    /**
     * Escribe o aprueba la nota de X de una entrada (por id o por la fecha que ocupa). No toca la
     * revisión, las notas web, sus aprobaciones ni la proyección pública. Aprobar es de Mati.
     */
    async setXNote(
      target: string,
      changes: { text?: string; approve?: boolean; expectedXRevision?: number },
      command: Command = {},
    ) {
      return execute<Entry>('x-note', { target, ...changes }, command, async (tx) => {
        if (changes.text === undefined && !changes.approve) {
          fail('INVALID', 'Indicá el texto, la aprobación o ambos');
        }
        let entryId = target;
        if (isIsoDate(target)) {
          const day = await tx.uow.get<Day>('DAY', target);
          entryId = day?.entryId ?? fail('NOT_FOUND', `${target} no tiene edición`);
        }
        const entry = await need<Entry>(tx.uow, 'ENTRY', entryId, 'la entrada');
        if (entry.state === 'rejected') fail('RULE_VIOLATION', 'La propuesta fue rechazada');
        const current = entry.xNote?.revision ?? 0;
        if (changes.expectedXRevision !== undefined && changes.expectedXRevision !== current) {
          fail(
            'VERSION_CONFLICT',
            `La nota de X está en la versión ${current}, no ${changes.expectedXRevision}`,
          );
        }
        if (changes.approve) onlyMati(tx.actor);
        const song = await songOf(tx.uow, entry);
        let changed = false;
        if (changes.text !== undefined) {
          const text = changes.text.normalize('NFC').trim();
          if (text === '') fail('INVALID', 'La nota de X está vacía');
          if (entry.xNote?.text !== text) {
            const before = entry.xNote && { text: entry.xNote.text, revision: current };
            entry.xNote = {
              text,
              revision: current + 1,
              updatedAt: stamp(),
              actor: tx.actor,
              ...(tx.principal && { principal: tx.principal }),
            };
            delete entry.xNoteApproval;
            changed = true;
            tx.event('x-noted', {
              entryId: entry.id,
              workId: entry.workId,
              date: entry.date,
              revision: entry.revision,
              before,
              after: { text, revision: current + 1 },
            });
          }
        }
        if (changes.approve) {
          if (!entry.xNote) fail('INVALID', 'Falta la nota de X');
          const post = composeEntryXPost(entry, song, entry.date ?? publicationStart);
          const problems = [...xNoteIssues(entry), ...[xPostIssue(post) ?? []].flat()];
          if (problems.length > 0) fail('INVALID', [...new Set(problems)].join('; '));
          if (!xNoteApproved(entry, song)) {
            const xNote = entry.xNote as NonNullable<Entry['xNote']>;
            entry.xNoteApproval = {
              revision: xNote.revision,
              hash: xNoteHashOf(entry, song),
              at: stamp(),
              actor: tx.actor,
              ...(tx.principal && { principal: tx.principal }),
            };
            changed = true;
            tx.event('x-approved', {
              entryId: entry.id,
              workId: entry.workId,
              date: entry.date,
              revision: entry.revision,
              after: { revision: xNote.revision, weight: post.ok ? post.weight : undefined },
            });
          }
        }
        if (changed) await tx.uow.put('ENTRY', entry.id, entry);
        return { data: entry };
      });
    },

    /**
     * Estado de la nota de X de una entrada, mirando la entrada misma (no la fecha): sin nota,
     * nunca aprobada, aprobación vigente o aprobación vencida por un cambio posterior.
     */
    async xNoteState(entryId: string): Promise<'none' | 'unapproved' | 'approved' | 'stale'> {
      const uow = new UnitOfWork(store);
      const entry = await need<Entry>(uow, 'ENTRY', entryId, 'la entrada');
      if (!entry.xNote) return 'none';
      if (!entry.xNoteApproval) return 'unapproved';
      return xNoteApproved(entry, await songOf(uow, entry)) ? 'approved' : 'stale';
    },

    /** Post de X de una fecha, también futura. Solo lee: no cambia la visibilidad pública. */
    async xPost(date: IsoDate): Promise<XPostView> {
      if (!isIsoDate(date)) fail('INVALID', 'Fecha no válida');
      const { pending, entry, song } = await pendingOf(new UnitOfWork(store), date);
      return viewXPost(date, pending, entry && song ? { entry, song } : undefined);
    },

    /** Próximas publicaciones de X, una por día desde `from` (mañana en Buenos Aires). */
    async xNext({ from, count = X_NEXT_DEFAULT_COUNT }: { from?: IsoDate; count?: number } = {}) {
      const start = from ?? addDays(getLocalDate(now(), X_NEXT_TIME_ZONE), 1);
      if (!isIsoDate(start)) fail('INVALID', 'Fecha no válida');
      if (!Number.isInteger(count) || count < 1 || count > X_NEXT_MAX_COUNT) {
        fail('INVALID', `La cantidad va de 1 a ${X_NEXT_MAX_COUNT}`);
      }
      const posts: XPostView[] = [];
      for (let i = 0; i < count; i += 1) posts.push(await service.xPost(addDays(start, i)));
      const summary: Record<XPostStatus | 'ready', number> = {
        approved: 0,
        pending: 0,
        invalid: 0,
        incomplete: 0,
        ready: 0,
      };
      for (const post of posts) {
        summary[post.status] += 1;
        if (post.ready) summary.ready += 1;
      }
      return {
        from: start,
        to: addDays(start, count - 1),
        timeZone: X_NEXT_TIME_ZONE,
        posts,
        summary,
      };
    },

    async show(entryId: string) {
      const uow = new UnitOfWork(store);
      const entry = await need<Entry>(uow, 'ENTRY', entryId, 'la entrada');
      const song = await songOf(uow, entry);
      return { entry, ...approvalsOf(entry, song, await vetoesOf(uow, song)) };
    },

    async entries() {
      const list = await entryList();
      return Promise.all(list.map((e) => service.show(e.id)));
    },

    async calendar(from: IsoDate, to: IsoDate) {
      if (!isIsoDate(from) || !isIsoDate(to) || from > to) fail('INVALID', 'Rango no válido');
      const days = (await store.list('DAY', { from, to })).map((i) => ({
        ...(i.data as Day),
        version: i.version ?? 0,
      }));
      const tracks = new Set((await store.list('TRACK', { from, to })).map((i) => i.date));
      return Promise.all(
        days.map(async (day) => ({
          ...day,
          visible: visible(day.date),
          projected: tracks.has(day.date),
          ...(day.entryId && { approvals: (await service.show(day.entryId)).status }),
        })),
      );
    },

    /** Reglas evaluadas al aprobar y el resultado de evaluar la fecha con los datos de hoy. */
    /** Con `withoutException`, evalúa como si la excepción guardada no existiera (efeméride caída). */
    async why(date: IsoDate, { withoutException = false }: { withoutException?: boolean } = {}) {
      const uow = new UnitOfWork(store);
      const day = await need<Day>(uow, 'DAY', date, 'la fecha');
      const version = (await uow.getRaw('DAY', date))?.version ?? 0;
      if (!day.entryId) return { day: { ...day, version } };
      const entry = await need<Entry>(uow, 'ENTRY', day.entryId, 'la entrada');
      const song = await songOf(uow, entry);
      const vetoes = await vetoesOf(uow, song);
      const { others, unadopted } = await neighbours(
        date,
        { entryId: entry.id, dates: [date] },
        { extras: false },
      );
      return {
        day: { ...day, version },
        approval: entry.selection,
        ...approvalsOf(entry, song, vetoes),
        evaluation: evaluate({
          candidate: candidateOf(song, entry),
          date,
          others,
          unadopted,
          vetoed: vetoedBy(vetoes),
          exception: withoutException ? undefined : day.exception,
          accepted: day.acceptedReviews,
        }),
      };
    },

    /**
     * Cómo quedaría una canción del catálogo en una fecha si se eligiera hoy, sin escribir nada:
     * el mismo motor que la asignación contra la programación vigente (la fecha se evalúa como
     * reemplazo) más `hypothetical`, otras elecciones todavía no guardadas. El actor es el
     * sistema: E-3 no vale y E-1/E-2 solo con su efeméride registrada. No aprueba ni reserva.
     */
    async assessCandidate(
      date: IsoDate,
      song: { workId: string; recordingId?: string },
      options: {
        exception?: EditorialException;
        ephemerisId?: string;
        hypothetical?: readonly Assigned[];
      } = {},
    ): Promise<CandidateAssessment> {
      if (!isIsoDate(date)) fail('INVALID', 'Fecha no válida');
      const uow = new UnitOfWork(store);
      const work =
        (await catalog.getWork(song.workId)) ??
        fail('NOT_FOUND', `No existe la obra ${song.workId}`);
      if (work.mergedInto) fail('INVALID', `${work.id} está fusionada en ${work.mergedInto}`);
      const recordingId = song.recordingId ?? work.preferredRecordingId;
      const loaded =
        (await loadSong(catalog, work, recordingId)) ??
        fail('NOT_FOUND', `La obra no tiene la grabación ${recordingId}`);
      const candidate = candidateOf(loaded);
      const day = await uow.get<Day>('DAY', date);
      const shown = visible(date);
      const { config, protectedThrough } = await protectionStatus({ store, now: now() });
      const scheduled = lastScheduledClose(now(), config).week.to;
      const dateStatus = {
        visible: shown,
        protected: !shown && (date <= protectedThrough || date <= scheduled),
        pinned: day?.pinned ?? false,
        ...(day?.entryId && { occupiedBy: day.entryId }),
        reservedFor: day?.entryId ? [] : (day?.reservedFor ?? []),
      };

      const ephemerisProblems: string[] = [];
      let exception = options.exception;
      const ephemerisId = options.exception?.ephemerisId ?? options.ephemerisId;
      if (ephemerisId !== undefined) {
        const eph = await readEphemeris(uow, ephemerisId);
        const related = { artistId: candidate.artistId, workId: work.id };
        const kind = exception?.kind;
        const problems = !eph
          ? ['no existe']
          : kind === 'E-1' || kind === 'E-2'
            ? describeProblems(exceptionSupport(eph, kind, date, related).problems)
            : describeProblems(usageProblems(eph, date, related));
        if (problems.length > 0) ephemerisProblems.push(`${ephemerisId}: ${problems}`);
        else if (eph && (kind === 'E-1' || kind === 'E-2')) {
          if (dateStatus.protected || shown) {
            ephemerisProblems.push(`${ephemerisId}: la fecha está protegida o visible`);
          }
          exception = { ...exception!, evidence: evidenceOf(eph), ephemerisId: eph.id };
        }
        // Una efeméride que no respalda deja la excepción sin efecto: el motor la ve vacía.
        if (ephemerisProblems.length > 0 && (kind === 'E-1' || kind === 'E-2')) {
          exception = undefined;
        }
      }

      const { others, unadopted } = await neighbours(date, { entryId: '', dates: [date] });
      const hypothetical = (options.hypothetical ?? []).filter((h) => h.date !== date);
      const evaluation = evaluate({
        candidate,
        date,
        others: [
          ...others.filter((o) => !hypothetical.some((h) => h.date === o.date)),
          ...hypothetical,
        ],
        unadopted,
        vetoed: vetoedBy(await vetoesOf(uow, loaded)),
        exception,
        actor: 'system',
      });
      return {
        date,
        workId: work.id,
        recordingId,
        candidate,
        dateStatus,
        evaluation,
        ephemerisProblems,
      };
    },

    /**
     * Revalida toda la ventana con los datos de hoy: reglas duras, vetos, datos, enlaces,
     * revisiones pendientes, fijadas y protección. Solo lee; no reprograma nada.
     */
    async assessWindow({
      from,
      to,
      protectedThrough,
    }: {
      from: IsoDate;
      to: IsoDate;
      protectedThrough?: IsoDate;
    }): Promise<WindowAssessment> {
      if (!isIsoDate(from) || !isIsoDate(to) || from > to) fail('INVALID', 'Rango no válido');
      if (addDays(from, MAX_WINDOW_DAYS) < to) {
        fail('INVALID', `La ventana tiene como máximo ${MAX_WINDOW_DAYS} días`);
      }
      const { start, end } = yearSpan(from, to);
      const facts = await assignedFacts(start, end, { tolerant: true });
      const days = new Map(facts.days.map((d) => [d.date, d]));
      const dates: DateAssessment[] = [];
      for (let date = from; date <= to; date = addDays(date, 1)) {
        dates.push(await assessDate(date, days.get(date), facts, protectedThrough));
      }
      return { from, to, ...(protectedThrough !== undefined && { protectedThrough }), dates };
    },

    async history({
      year,
      ...filter
    }: { date?: IsoDate; workId?: string; entryId?: string; year?: number } = {}) {
      const events: EditorialEvent[] = [];
      const last = year ?? Number(stamp().slice(0, 4));
      for (let period = year ?? 2026; period <= last; period += 1) {
        events.push(...(await store.list(`EVENT#${period}`)).map((i) => i.data as EditorialEvent));
      }
      return events.filter((event) =>
        Object.entries(filter).every(
          ([key, value]) => value === undefined || event[key as keyof typeof filter] === value,
        ),
      );
    },

    /** Vetos de obra y de artista, vigentes y revocados (el registro no se borra). */
    async vetoes(): Promise<Veto[]> {
      return (await store.list('VETO')).map((item) => item.data as Veto);
    },
  };
  return service;
}

export type EditorialService = ReturnType<typeof createEditorialService>;

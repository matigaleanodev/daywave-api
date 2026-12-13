/**
 * Órdenes sobre efemérides: recopilación automática, registro manual, decisiones de Mati y
 * reverificación. Cada orden es idempotente (`REQ`), deja un evento en `EVENT#<año>` y se guarda
 * en una transacción condicionada por versión. Nada de esto toca la programación (DAY, ENTRY,
 * TRACK): reservar o usar una efeméride es otra acción.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { CatalogRepository } from '../catalog/repository.ts';
import { addDays, getEditorialDate, isIsoDate, type IsoDate } from '../shared/dates.ts';
import {
  EditorialError,
  REQUEST_ID_PATTERN,
  type Command,
  type EditorialErrorCode,
  type Outcome,
} from '../editorial/service.ts';
import { EditorialConflictError, type EditorialStore } from '../editorial/store.ts';
import { RULES_VERSION, type Actor, type EditorialEvent } from '../editorial/types.ts';
import { UnitOfWork } from '../editorial/unit-of-work.ts';
import {
  EPHEMERIS_KINDS,
  EphemerisDomainError,
  MANUAL_KINDS,
  MAX_LABEL_LENGTH,
  MAX_SOURCES,
  PRIORITIES,
  SOURCE_PROVIDERS,
  applyCheck,
  classify,
  dateProblems,
  ephemerisId,
  evidenceProblems,
  identityOf,
  occurrencesBetween,
  sortKeyOf,
  transition,
  type CheckResult,
  type DateValue,
  type Entities,
  type Ephemeris,
  type EphemerisEventAction,
  type EphemerisKind,
  type EphemerisSource,
  type EphemerisStatus,
  type Priority,
  type PriorityDecision,
  type Recurrence,
  type Subject,
} from './model.ts';
import {
  createEphemerisRepository,
  stageAlias,
  stageGet,
  stagePut,
  type OccurrenceView,
} from './repository.ts';

export interface EphemerisCommand extends Command {
  /** `revision` que Mati vio; si cambió, la orden falla con VERSION_CONFLICT. */
  expectedVersion?: number;
}

/** Lo que entrega la recopilación: valores ya normalizados y contrastados. */
export interface Observation {
  kind: EphemerisKind;
  subject: Omit<Subject, 'kind'>;
  label: string;
  value: DateValue;
  recurrence: Recurrence;
  entities: Entities;
  sources: EphemerisSource[];
  /** Resultado del contraste entre fuentes (hilo de recopilación). */
  assessment: { outcome: 'agree' | 'disagree' | 'insufficient'; reasons: string[] };
  mourning?: boolean;
}

export interface ManualEphemeris extends Omit<Subject, 'kind'> {
  kind: EphemerisKind;
  label: string;
  value: DateValue;
  recurrence: Recurrence;
  entities?: Partial<Entities>;
  sources: EphemerisSource[];
  mourning?: boolean;
  /** Prioridad de Mati para la ocurrencia de un año editorial. */
  priority?: { year: number; level: Priority };
}

export interface EphemerisPatch {
  label?: string;
  value?: DateValue;
  recurrence?: Recurrence;
  entities?: Partial<Entities>;
  sources?: EphemerisSource[];
  mourning?: boolean;
}

export interface IngestItem {
  id?: string;
  identity?: string;
  outcome: 'created' | 'updated' | 'unchanged' | 'invalid';
  status?: EphemerisStatus;
  /** Era verificada y dejó de serlo: quien la usa debe revisar reservas y excepciones. */
  lostValidity: boolean;
  problems?: string[];
}

export interface ListFilter {
  from?: IsoDate;
  to?: IsoDate;
  kind?: EphemerisKind;
  priority?: Priority;
  status?: EphemerisStatus;
  artistId?: string;
  workId?: string;
}

export interface ListedEphemeris {
  ephemeris: Ephemeris;
  date?: IsoDate;
  editorialYear?: number;
  anniversary?: number;
  priority?: PriorityDecision;
}

export type EphemerisOutcome = Outcome<Ephemeris> & { lostValidity: boolean };

export interface EphemerisEvent extends EditorialEvent {
  action: EphemerisEventAction;
  ephemerisId: string;
}

/** Ventana de la recopilación mensual (política 1.2, §5). */
export const COLLECTION_HORIZON_DAYS = 90;
export const MAX_OBSERVATIONS_PER_CALL = 200;
const MAX_ATTEMPTS = 6;
const MAX_REFERENCE_LENGTH = 500;
const MAX_MERGE_HOPS = 10;
const ARTIST_ID = /^art_[A-Za-z0-9_-]+$/;
const WORK_ID = /^wrk_[A-Za-z0-9_-]+$/;
const QID = /^Q\d+$/;
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SPOTIFY = /spotify/i;

const DOMAIN_CODES: Record<EphemerisDomainError['code'], EditorialErrorCode> = {
  INVALID: 'INVALID',
  EVIDENCE_INSUFFICIENT: 'RULE_VIOLATION',
  INVALID_TRANSITION: 'INVALID',
};

const canonical = (value: unknown) =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  );
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const unique = <T>(values: T[]) => [...new Set(values)];
const sourceKey = (s: EphemerisSource) =>
  `${s.provider}|${s.reference.trim().replace(/\/+$/, '').toLowerCase()}`;
const summary = (e: Ephemeris) => ({
  status: e.status,
  statusBasis: e.statusBasis,
  key: sortKeyOf(e),
  revision: e.revision,
});

function invalid(message: string): never {
  throw new EditorialError('INVALID', message);
}

function sourceProblems(sources: EphemerisSource[]): string[] {
  const problems: string[] = [];
  if (sources.length > MAX_SOURCES) problems.push('too-many-sources');
  for (const s of sources) {
    if (!SOURCE_PROVIDERS.includes(s.provider)) problems.push('source-provider');
    if (
      typeof s.reference !== 'string' ||
      !s.reference.trim() ||
      s.reference.length > MAX_REFERENCE_LENGTH
    ) {
      problems.push('source-reference');
    }
    // Spotify no es fuente de verificación ni entra al modelo.
    if (SPOTIFY.test(s.reference ?? '') || SPOTIFY.test(s.publisher ?? '')) {
      problems.push('spotify');
    }
    if (!s.value || dateProblems(s.value).length > 0) problems.push('source-value');
    if (typeof s.retrievedAt !== 'string' || Number.isNaN(Date.parse(s.retrievedAt))) {
      problems.push('source-retrieved-at');
    }
  }
  return unique(problems);
}

function entityProblems(entities: Partial<Entities>): string[] {
  const problems: string[] = [];
  if ((entities.artistIds ?? []).some((id) => !ARTIST_ID.test(id))) problems.push('artist-id');
  if ((entities.workIds ?? []).some((id) => !WORK_ID.test(id))) problems.push('work-id');
  if ((entities.wikidata ?? []).some((id) => !QID.test(id))) problems.push('wikidata');
  if ((entities.musicbrainz ?? []).some((id) => !MBID.test(id))) problems.push('musicbrainz');
  if (entities.releaseGroupMbid !== undefined && !MBID.test(entities.releaseGroupMbid)) {
    problems.push('release-group');
  }
  return problems;
}

const normalizeEntities = (entities: Partial<Entities> = {}): Entities => ({
  artistIds: unique(entities.artistIds ?? []),
  workIds: unique(entities.workIds ?? []),
  musicbrainz: unique(entities.musicbrainz ?? []),
  wikidata: unique(entities.wikidata ?? []),
  ...(entities.releaseGroupMbid && { releaseGroupMbid: entities.releaseGroupMbid }),
});

function mergeEntities(a: Entities, b: Entities): Entities {
  return normalizeEntities({
    artistIds: [...a.artistIds, ...b.artistIds],
    workIds: [...a.workIds, ...b.workIds],
    musicbrainz: [...a.musicbrainz, ...b.musicbrainz],
    wikidata: [...a.wikidata, ...b.wikidata],
    ...((a.releaseGroupMbid ?? b.releaseGroupMbid) && {
      releaseGroupMbid: a.releaseGroupMbid ?? b.releaseGroupMbid,
    }),
  });
}

/** Une fuentes por proveedor y referencia; una misma fuente sin cambios conserva su consulta. */
function mergeSources(current: EphemerisSource[], incoming: EphemerisSource[]): EphemerisSource[] {
  const byKey = new Map(current.map((s) => [sourceKey(s), s]));
  for (const source of incoming) {
    const previous = byKey.get(sourceKey(source));
    const same =
      previous &&
      canonical({ ...previous, retrievedAt: '' }) === canonical({ ...source, retrievedAt: '' });
    if (!same) byKey.set(sourceKey(source), source);
  }
  return [...byKey.values()];
}

const dateOf = (e: Pick<Ephemeris, 'year' | 'month' | 'day' | 'precision'>): DateValue => ({
  ...(e.year !== undefined && { year: e.year }),
  ...(e.month !== undefined && { month: e.month }),
  ...(e.day !== undefined && { day: e.day }),
  precision: e.precision,
});
const sameDate = (a: DateValue, b: DateValue) => canonical(a) === canonical(b);

function withDate(e: Ephemeris, value: DateValue): Ephemeris {
  const next = { ...e, precision: value.precision };
  delete next.year;
  delete next.month;
  delete next.day;
  return { ...next, ...dateOf(value) };
}

/** Años editoriales con ocurrencia dentro del horizonte. */
function horizonYears(e: Ephemeris, horizon: { from: IsoDate; to: IsoDate }): number[] {
  return unique(occurrencesBetween(e, horizon.from, horizon.to).map((o) => o.editorialYear));
}

/** Clasificación por regla de las ocurrencias del horizonte; lo decidido por Mati no se toca. */
function classifyHorizon(e: Ephemeris, horizon: { from: IsoDate; to: IsoDate }): Ephemeris {
  const priorities = { ...e.priorities };
  for (const year of horizonYears(e, horizon)) {
    if (priorities[String(year)]?.basis === 'mati') continue;
    const decision = classify({ ...e, priorities: {} }, year, {});
    if (decision) priorities[String(year)] = decision;
  }
  return { ...e, priorities };
}

export function createEphemerisService({
  store,
  catalog,
  now = () => new Date(),
  newId = () => randomBytes(9).toString('base64url'),
}: {
  store: EditorialStore;
  catalog: CatalogRepository;
  now?: () => Date;
  newId?: () => string;
}) {
  const repository = createEphemerisRepository(store);
  const fail = (code: EditorialErrorCode, message: string): never => {
    throw new EditorialError(code, message);
  };

  /** Sigue `mergedInto` hasta la obra vigente. */
  async function activeWork(workId: string): Promise<string | undefined> {
    let work = await catalog.getWork(workId);
    for (let hops = 0; work?.mergedInto && hops < MAX_MERGE_HOPS; hops += 1) {
      work = await catalog.getWork(work.mergedInto);
    }
    return work && !work.mergedInto ? work.id : undefined;
  }

  async function requireEntities(entities: Partial<Entities>) {
    const problems = entityProblems(entities);
    if (problems.length > 0) invalid(`Entidades no válidas: ${problems.join(', ')}`);
    for (const id of entities.artistIds ?? []) {
      if (!(await catalog.getArtist(id))) fail('NOT_FOUND', `No existe el artista ${id}`);
    }
    for (const id of entities.workIds ?? []) {
      if (!(await catalog.getWork(id))) fail('NOT_FOUND', `No existe la obra ${id}`);
    }
  }

  interface Step {
    data: Ephemeris;
    lostValidity: boolean;
    /** Sin cambios: no se escribe nada, ni historial ni `REQ`. */
    noop?: boolean;
  }

  interface Tx {
    uow: UnitOfWork;
    actor: Actor;
    event(action: EphemerisEventAction, ephemeris: Ephemeris, before?: Ephemeris): void;
  }

  /** Igual que las órdenes editoriales de 06b: idempotencia, evento y reintento por conflicto. */
  async function execute(
    name: string,
    payload: unknown,
    command: EphemerisCommand,
    defaultActor: Actor,
    body: (tx: Tx) => Promise<Step>,
  ): Promise<EphemerisOutcome & { noop: boolean }> {
    const {
      requestId = `req_${newId()}`,
      actor = defaultActor,
      principal,
      reason,
      dryRun = false,
    } = command;
    if (!REQUEST_ID_PATTERN.test(requestId)) invalid('requestId no válido');
    if (actor === 'mati' && !reason?.trim()) invalid('Las órdenes de Mati necesitan motivo');
    const fingerprint = hash([name, payload, actor, reason ?? null, principal ?? null]);
    let conflict: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const uow = new UnitOfWork(store);
      const previous = await uow.get<{
        fingerprint: string;
        result: { data: Ephemeris; lostValidity: boolean; eventId?: string };
      }>('REQ', requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) {
          fail('REQUEST_REUSED', `requestId ${requestId} ya se usó con otra orden`);
        }
        return {
          ...previous.result,
          warnings: [],
          requestId,
          dryRun: false,
          replayed: true,
          noop: false,
        };
      }
      const at = now().toISOString();
      const events: EphemerisEvent[] = [];
      let step: Step;
      try {
        step = await body({
          uow,
          actor,
          event: (action, ephemeris, before) => {
            events.push({
              id: `evt_${newId()}`,
              at,
              actor,
              ...(principal && { principal }),
              action,
              requestId,
              ephemerisId: ephemeris.id,
              ...(reason !== undefined && { reason }),
              ...(before && { before: summary(before) }),
              after: summary(ephemeris),
              rulesVersion: RULES_VERSION,
            });
          },
        });
      } catch (error) {
        if (error instanceof EphemerisDomainError) {
          throw new EditorialError(DOMAIN_CODES[error.code], error.message);
        }
        throw error;
      }
      const eventId = events[0]?.id;
      const result = {
        data: step.data,
        lostValidity: step.lostValidity,
        ...(!dryRun && eventId && { eventId }),
      };
      const outcome = {
        ...result,
        warnings: [],
        requestId,
        dryRun,
        replayed: false,
        noop: step.noop ?? false,
      };
      if (dryRun || step.noop) return outcome;
      for (const event of events) {
        await uow.put(`EVENT#${at.slice(0, 4)}`, `${event.at}#${event.id}`, event);
      }
      await uow.put('REQ', requestId, { fingerprint, result, at });
      try {
        await store.transact(uow.writes());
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

  /** Lectura para una orden de Mati, con la versión que vio. */
  async function load(uow: UnitOfWork, id: string, expected?: number) {
    const found = await stageGet(uow, id);
    if (!found) return fail('NOT_FOUND', `No existe la efeméride ${id}`);
    if (expected !== undefined && found.ephemeris.revision !== expected) {
      fail(
        'VERSION_CONFLICT',
        `La efeméride ${id} está en la versión ${found.ephemeris.revision}, no ${expected}`,
      );
    }
    return found;
  }

  const bump = (e: Ephemeris): Ephemeris => ({
    ...e,
    revision: e.revision + 1,
    updatedAt: now().toISOString(),
  });

  /** Registro existente equivalente: misma obra tras una fusión del catálogo. */
  async function findEquivalent(kind: EphemerisKind, workId: string | undefined) {
    if (kind !== 'work-anniversary' || !workId) return undefined;
    for (const candidate of await repository.listAll()) {
      if (candidate.kind !== kind) continue;
      const own = candidate.identity.split('|')[1];
      if (own && (await activeWork(own)) === workId) return candidate;
    }
    return undefined;
  }

  function recordFromObservation(obs: Observation, identity: string, at: string): Ephemeris {
    return withDate(
      {
        id: ephemerisId(identity),
        identity,
        kind: obs.kind,
        label: obs.label.trim(),
        precision: obs.value.precision,
        recurrence: obs.recurrence,
        entities: normalizeEntities(obs.entities),
        sources: mergeSources([], obs.sources),
        status: 'pending',
        statusBasis: 'automatic',
        reviewReasons: [],
        mourning: obs.mourning ?? obs.kind === 'death',
        priorities: {},
        origin: 'collector',
        revision: 1,
        createdAt: at,
        updatedAt: at,
      },
      obs.value,
    );
  }

  /** Aplica la observación sin pisar decisiones de Mati ni invalidar por un fallo parcial. */
  function applyObservation(current: Ephemeris, obs: Observation): Ephemeris {
    const at = now();
    let next: Ephemeris = {
      ...current,
      sources: mergeSources(current.sources, obs.sources),
      entities: mergeEntities(current.entities, normalizeEntities(obs.entities)),
      mourning: current.mourning || (obs.mourning ?? false),
    };
    const automatic = current.origin === 'collector' && current.statusBasis === 'automatic';
    const dateChanged = automatic && !sameDate(dateOf(current), obs.value);
    if (automatic) {
      next = withDate({ ...next, label: obs.label.trim(), recurrence: obs.recurrence }, obs.value);
    }
    if (current.statusBasis === 'mati') {
      if (obs.assessment.outcome === 'disagree') {
        next = { ...next, reviewReasons: unique([...next.reviewReasons, 'sources-disagree']) };
      }
      return next;
    }
    if (next.status === 'verified') {
      const contradicted = obs.assessment.outcome === 'disagree';
      const unconfirmedMove = dateChanged && obs.assessment.outcome !== 'agree';
      const stillValid = evidenceProblems(next, 'system').length === 0;
      // Un fallo parcial (`insufficient`) sin cambio de fecha no invalida lo verificado.
      if (contradicted || unconfirmedMove || (dateChanged && !stillValid)) {
        return transition(next, 'pending', {
          actor: 'system',
          now: at,
          reason: contradicted ? 'sources-disagree' : 'date-changed',
        });
      }
      return next;
    }
    if (next.status === 'pending') {
      const problems = evidenceProblems(next, 'system');
      if (obs.assessment.outcome === 'agree' && problems.length === 0) {
        return transition(next, 'verified', { actor: 'system', now: at });
      }
      return { ...next, reviewReasons: unique([...obs.assessment.reasons, ...problems]) };
    }
    return next;
  }

  const comparable = (e: Ephemeris) => canonical({ ...e, updatedAt: '' });

  async function ingestOne(
    obs: Observation,
    base: string,
    command: EphemerisCommand,
    horizon: { from: IsoDate; to: IsoDate },
  ): Promise<IngestItem> {
    const problems = [
      ...(EPHEMERIS_KINDS.includes(obs.kind) ? [] : ['kind']),
      ...(MANUAL_KINDS.includes(obs.kind) ? ['manual-kind'] : []),
      ...(obs.label?.trim() && obs.label.length <= MAX_LABEL_LENGTH ? [] : ['label']),
      ...dateProblems({ ...obs.value, recurrence: obs.recurrence }),
      ...sourceProblems(obs.sources ?? []),
      ...entityProblems(obs.entities ?? {}),
    ];
    let identity: string;
    let subjectWork: string | undefined;
    try {
      subjectWork = obs.subject.workId && (await activeWork(obs.subject.workId));
      if (obs.subject.workId && !subjectWork) problems.push('unknown-work');
      identity = identityOf({
        kind: obs.kind,
        ...obs.subject,
        ...(subjectWork && { workId: subjectWork }),
      });
    } catch (error) {
      if (!(error instanceof EphemerisDomainError)) throw error;
      return { outcome: 'invalid', lostValidity: false, problems: [...problems, 'identity'] };
    }
    if (problems.length > 0) {
      return { identity, outcome: 'invalid', lostValidity: false, problems: unique(problems) };
    }
    const id = ephemerisId(identity);
    const requestId = `${base.slice(0, 80)}-${hash(identity).slice(0, 12)}`;
    let outcome: IngestItem['outcome'] = 'unchanged';
    const result = await execute(
      'ingest',
      obs,
      { ...command, requestId, actor: 'system' },
      'system',
      async ({ uow, event }) => {
        let found = await stageGet(uow, id);
        if (!found) {
          const equivalent = await findEquivalent(obs.kind, subjectWork);
          if (equivalent) {
            found = await stageGet(uow, equivalent.id);
            if (found) await stageAlias(uow, id, equivalent.id);
          }
        }
        if (!found) {
          const created = classifyHorizon(
            applyObservation(recordFromObservation(obs, identity, now().toISOString()), obs),
            horizon,
          );
          await stagePut(uow, created);
          event('ephemeris-recorded', created);
          outcome = 'created';
          return { data: created, lostValidity: false };
        }
        const current = found.ephemeris;
        const merged = classifyHorizon(applyObservation(current, obs), horizon);
        if (comparable(merged) === comparable(current)) {
          outcome = 'unchanged';
          return { data: current, lostValidity: false, noop: true };
        }
        const next = bump(merged);
        await stagePut(uow, next, found.key);
        const action =
          next.status !== current.status
            ? next.status === 'verified'
              ? 'ephemeris-verified'
              : 'ephemeris-reopened'
            : 'ephemeris-updated';
        event(action, next, current);
        outcome = 'updated';
        return {
          data: next,
          lostValidity: current.status === 'verified' && next.status !== 'verified',
        };
      },
    );
    return {
      id: result.data.id,
      identity: result.data.identity,
      outcome: result.replayed ? 'unchanged' : outcome,
      status: result.data.status,
      lostValidity: result.lostValidity,
    };
  }

  /** Orden de Mati sobre un registro existente. */
  function decide(
    name: string,
    id: string,
    payload: unknown,
    command: EphemerisCommand,
    change: (current: Ephemeris) => { next: Ephemeris; action: EphemerisEventAction },
  ): Promise<EphemerisOutcome> {
    return execute(
      name,
      { id, payload, expectedVersion: command.expectedVersion ?? null },
      command,
      'mati',
      async ({ uow, event }) => {
        const { ephemeris: current, key } = await load(uow, id, command.expectedVersion);
        const { next: changed, action } = change(current);
        const next = bump(changed);
        await stagePut(uow, next, key);
        event(action, next, current);
        return {
          data: next,
          lostValidity: current.status === 'verified' && next.status !== 'verified',
        };
      },
    );
  }

  /** Si un cambio de Mati deja sin evidencia lo verificado automáticamente, vuelve a pendiente. */
  function revalidate(e: Ephemeris, reason: string, actor: Actor): Ephemeris {
    if (e.status !== 'verified') return e;
    const basisActor = e.statusBasis === 'mati' ? 'mati' : 'system';
    if (evidenceProblems(e, basisActor).length === 0) return e;
    return transition(e, 'pending', { actor, now: now(), reason });
  }

  return {
    repository,

    /** Recopilación: una transacción por registro, reanudable y sin escrituras si nada cambió. */
    async ingest(
      observations: Observation[],
      command: EphemerisCommand & { horizon?: { from: IsoDate; to: IsoDate } } = {},
    ): Promise<{ items: IngestItem[]; requestId: string }> {
      if (observations.length > MAX_OBSERVATIONS_PER_CALL) {
        invalid(`Más de ${MAX_OBSERVATIONS_PER_CALL} observaciones en una llamada`);
      }
      const base = command.requestId ?? `ingest_${newId()}`;
      if (!REQUEST_ID_PATTERN.test(base)) invalid('requestId no válido');
      const today = getEditorialDate(now());
      const horizon = command.horizon ?? {
        from: today,
        to: addDays(today, COLLECTION_HORIZON_DAYS),
      };
      if (!isIsoDate(horizon.from) || !isIsoDate(horizon.to)) invalid('Horizonte no válido');
      const rest = { ...command };
      delete rest.horizon;
      const items: IngestItem[] = [];
      for (const obs of observations) items.push(await ingestOne(obs, base, rest, horizon));
      return { items, requestId: base };
    },

    async register(input: ManualEphemeris, command: EphemerisCommand = {}) {
      const { kind, slug, artistId, workId, releaseGroupMbid, wikidata } = input;
      if (!EPHEMERIS_KINDS.includes(kind)) invalid('Tipo de efeméride no válido');
      if (!input.label?.trim() || input.label.length > MAX_LABEL_LENGTH) invalid('label no válido');
      const problems = [
        ...dateProblems({ ...input.value, recurrence: input.recurrence }),
        ...sourceProblems(input.sources ?? []),
      ];
      if (input.recurrence !== 'annual' && input.recurrence !== 'once') problems.push('recurrence');
      if (input.priority) {
        if (!PRIORITIES.includes(input.priority.level)) problems.push('priority');
        if (!Number.isInteger(input.priority.year)) problems.push('priority-year');
      }
      if (problems.length > 0) invalid(`Datos no válidos: ${unique(problems).join(', ')}`);
      let identity: string;
      try {
        identity = identityOf({ kind, slug, artistId, workId, releaseGroupMbid, wikidata });
      } catch (error) {
        if (error instanceof EphemerisDomainError) invalid(error.message);
        throw error;
      }
      const entities = normalizeEntities({
        ...input.entities,
        artistIds: [...(artistId ? [artistId] : []), ...(input.entities?.artistIds ?? [])],
        workIds: [...(workId ? [workId] : []), ...(input.entities?.workIds ?? [])],
        ...((releaseGroupMbid ?? input.entities?.releaseGroupMbid) && {
          releaseGroupMbid: releaseGroupMbid ?? input.entities?.releaseGroupMbid,
        }),
      });
      await requireEntities(entities);
      return execute('register', input, command, 'mati', async ({ uow, event }) => {
        const id = ephemerisId(identity);
        if (await stageGet(uow, id)) fail('ALREADY_EXISTS', `La efeméride ${id} ya existe`);
        const at = now().toISOString();
        const created = withDate(
          {
            id,
            identity,
            kind,
            label: input.label.trim(),
            precision: input.value.precision,
            recurrence: input.recurrence,
            entities,
            sources: mergeSources([], input.sources),
            status: 'pending',
            statusBasis: 'automatic',
            reviewReasons: [],
            mourning: input.mourning ?? kind === 'death',
            priorities: input.priority
              ? {
                  [String(input.priority.year)]: {
                    level: input.priority.level,
                    basis: 'mati',
                    rule: 'mati',
                  },
                }
              : {},
            origin: 'manual',
            revision: 1,
            createdAt: at,
            updatedAt: at,
          },
          input.value,
        );
        await stagePut(uow, created);
        event('ephemeris-recorded', created);
        return { data: created, lostValidity: false };
      });
    },

    async update(id: string, patch: EphemerisPatch, command: EphemerisCommand = {}) {
      const problems = [
        ...(patch.value
          ? dateProblems({
              ...patch.value,
              ...(patch.recurrence && { recurrence: patch.recurrence }),
            })
          : []),
        ...(patch.sources ? sourceProblems(patch.sources) : []),
        ...(patch.label !== undefined &&
        (!patch.label.trim() || patch.label.length > MAX_LABEL_LENGTH)
          ? ['label']
          : []),
      ];
      if (problems.length > 0) invalid(`Datos no válidos: ${unique(problems).join(', ')}`);
      if (patch.entities) await requireEntities(patch.entities);
      return decide('update', id, patch, command, (current) => {
        let next: Ephemeris = {
          ...current,
          ...(patch.label !== undefined && { label: patch.label.trim() }),
          ...(patch.recurrence && { recurrence: patch.recurrence }),
          ...(patch.entities && { entities: normalizeEntities(patch.entities) }),
          ...(patch.sources && { sources: mergeSources([], patch.sources) }),
          ...(patch.mourning !== undefined && { mourning: patch.mourning }),
        };
        if (patch.value) next = withDate(next, patch.value);
        const once = { ...dateOf(next), recurrence: next.recurrence };
        if (dateProblems(once).length > 0) invalid('La fecha no es válida para su recurrencia');
        const dateChanged = !sameDate(dateOf(current), dateOf(next));
        if (dateChanged && next.status === 'verified') {
          next = transition(next, 'pending', {
            actor: 'mati',
            now: now(),
            reason: 'date-corrected',
          });
        } else if (next.mourning && !current.mourning && next.statusBasis === 'automatic') {
          next =
            next.status === 'verified'
              ? transition(next, 'pending', { actor: 'mati', now: now(), reason: 'mourning' })
              : next;
        } else {
          next = revalidate(next, 'evidence-changed', 'mati');
        }
        return { next, action: 'ephemeris-updated' };
      });
    },

    verify(id: string, command: EphemerisCommand = {}) {
      return decide('verify', id, null, command, (current) => ({
        next: transition(current, 'verified', { actor: 'mati', now: now() }),
        action: 'ephemeris-verified',
      }));
    },

    reject(id: string, command: EphemerisCommand = {}) {
      return decide('reject', id, null, command, (current) => ({
        next: transition(current, 'rejected', { actor: 'mati', now: now() }),
        action: 'ephemeris-rejected',
      }));
    },

    reopen(id: string, command: EphemerisCommand = {}) {
      return decide('reopen', id, null, command, (current) => ({
        next: transition(current, 'pending', { actor: 'mati', now: now(), reason: 'reopened' }),
        action: 'ephemeris-reopened',
      }));
    },

    /** Prioridad de Mati para un año editorial; `null` devuelve la decisión a la regla. */
    setPriority(id: string, year: number, level: Priority | null, command: EphemerisCommand = {}) {
      if (!Number.isInteger(year) || year < 2027 || year > 9999) invalid('Año editorial no válido');
      if (level !== null && !PRIORITIES.includes(level)) invalid('Prioridad no válida');
      return decide('priority', id, { year, level }, command, (current) => {
        const priorities = { ...current.priorities };
        if (level === null) delete priorities[String(year)];
        else priorities[String(year)] = { level, basis: 'mati', rule: 'mati' };
        return { next: { ...current, priorities }, action: 'ephemeris-prioritized' };
      });
    },

    addSource(id: string, source: EphemerisSource, command: EphemerisCommand = {}) {
      const problems = sourceProblems([source]);
      if (problems.length > 0) invalid(`Fuente no válida: ${problems.join(', ')}`);
      return decide('add-source', id, source, command, (current) => ({
        next: revalidate(
          { ...current, sources: mergeSources(current.sources, [source]) },
          'evidence-changed',
          'mati',
        ),
        action: 'ephemeris-updated',
      }));
    },

    /** Resultado de una reverificación (la consulta externa ocurre antes, fuera de la orden). */
    async recordCheck(
      id: string,
      check: Omit<CheckResult, 'at'> & { sources?: EphemerisSource[] },
      command: EphemerisCommand = {},
    ): Promise<EphemerisOutcome> {
      if (!['confirmed', 'contradicted', 'unavailable', 'insufficient'].includes(check.outcome)) {
        invalid('Resultado de verificación no válido');
      }
      const problems = sourceProblems(check.sources ?? []);
      if (problems.length > 0) invalid(`Fuente no válida: ${problems.join(', ')}`);
      const { sources = [], ...result } = check;
      return execute(
        'check',
        { id, check: result, sources },
        { ...command, actor: command.actor ?? 'system' },
        'system',
        async ({ uow, event }) => {
          const { ephemeris: current, key } = await load(uow, id, command.expectedVersion);
          // Las fuentes consultadas quedan como procedencia, sin cambiar la fecha del registro.
          const withSources = { ...current, sources: mergeSources(current.sources, sources) };
          const { next: checked, lostValidity } = applyCheck(withSources, result, now());
          const next = bump(checked);
          await stagePut(uow, next, key);
          event('ephemeris-checked', next, current);
          return { data: next, lostValidity };
        },
      );
    },

    async get(id: string): Promise<{ data: Ephemeris; version: number }> {
      const found = await repository.get(id);
      if (!found) return fail('NOT_FOUND', `No existe la efeméride ${id}`);
      return { data: found.ephemeris, version: found.ephemeris.revision };
    },

    /** Historial de un registro desde su alta. */
    async history(id: string): Promise<EphemerisEvent[]> {
      const found = await repository.get(id);
      const first = Number((found?.ephemeris.createdAt ?? now().toISOString()).slice(0, 4));
      const last = now().getUTCFullYear();
      const events: EphemerisEvent[] = [];
      for (let year = first; year <= last; year += 1) {
        for (const item of await store.list(`EVENT#${year}`)) {
          const event = item.data as EphemerisEvent;
          if (event.ephemerisId === id || (found && event.ephemerisId === found.ephemeris.id)) {
            events.push(event);
          }
        }
      }
      return events.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
    },

    /** Con `from` y `to`, ocurrencias de ese tramo; sin ellos, los registros. */
    async list(filter: ListFilter = {}): Promise<ListedEphemeris[]> {
      const matches = (e: Ephemeris) =>
        (!filter.kind || e.kind === filter.kind) &&
        (!filter.status || e.status === filter.status) &&
        (!filter.artistId || e.entities.artistIds.includes(filter.artistId)) &&
        (!filter.workId || e.entities.workIds.includes(filter.workId));
      if (filter.from || filter.to) {
        if (!filter.from || !filter.to || !isIsoDate(filter.from) || !isIsoDate(filter.to)) {
          invalid('from y to van juntos, en formato YYYY-MM-DD');
        }
        let views: OccurrenceView[];
        try {
          views = await repository.occurrences(filter.from, filter.to);
        } catch (error) {
          if (error instanceof RangeError) invalid(error.message);
          throw error;
        }
        return views
          .filter((v) => matches(v.ephemeris))
          .filter((v) => !filter.priority || v.priority?.level === filter.priority)
          .map(({ ephemeris, date, editorialYear, anniversary, priority }) => ({
            ephemeris,
            date,
            editorialYear,
            ...(anniversary !== undefined && { anniversary }),
            ...(priority && { priority }),
          }));
      }
      return (await repository.listAll())
        .filter(matches)
        .filter(
          (e) =>
            !filter.priority ||
            Object.values(e.priorities).some((p) => p.level === filter.priority),
        )
        .map((ephemeris) => ({ ephemeris }));
    },
  };
}
export type EphemerisService = ReturnType<typeof createEphemerisService>;

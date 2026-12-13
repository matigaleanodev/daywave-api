/**
 * Efemérides (EPH): oportunidades editoriales verificables. Recopilar, verificar, usar, reservar y
 * aprobar una canción son pasos distintos; este módulo solo modela el registro y sus reglas.
 * Puro: no conoce proveedores, persistencia ni Spotify.
 */
import { createHash } from 'node:crypto';
import { addDays, type IsoDate } from '../shared/dates.ts';
import type { Actor } from '../editorial/types.ts';

export const EPHEMERIS_PARTITION = 'EPH';
/** Guardián de identidad y puntero a la clave actual: `EPHID/<id>`. */
export const EPHEMERIS_ID_PARTITION = 'EPHID';
export const EPHEMERIS_ID_PATTERN = /^eph_[A-Za-z0-9_-]{16}$/;
/** Ciclo mensual de revisión de la política: una verificación vence a los 30 días. */
export const REVIEW_AFTER_DAYS = 30;
export const MAX_LABEL_LENGTH = 200;
export const MAX_SOURCES = 20;

export const EPHEMERIS_KINDS = [
  'birth',
  'death',
  'work-anniversary',
  'album-anniversary',
  'music-event',
  'argentine-date',
  'editorial-opportunity',
] as const;
export type EphemerisKind = (typeof EPHEMERIS_KINDS)[number];
/** Tipos que se registran a mano, sin entidad del catálogo que los identifique. */
export const MANUAL_KINDS: readonly EphemerisKind[] = [
  'music-event',
  'argentine-date',
  'editorial-opportunity',
];

export type Precision = 'day' | 'month' | 'year';
export type Recurrence = 'annual' | 'once';
export type EphemerisStatus = 'pending' | 'verified' | 'rejected';
export const PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const;
export type Priority = (typeof PRIORITIES)[number];

export const SOURCE_PROVIDERS = [
  'musicbrainz',
  'wikidata',
  'official',
  'reference',
  'press',
  'social',
  'editorial',
] as const;
export type SourceProvider = (typeof SOURCE_PROVIDERS)[number];

export interface DateValue {
  year?: number;
  month?: number;
  day?: number;
  precision: Precision;
}

/** Qué hecho fecha la fuente. Solo `original-release` y `event` sirven para verificar. */
export type SourceAspect =
  'original-release' | 'reissue' | 'recording' | 'country-release' | 'event' | 'announcement';

export interface EphemerisSource {
  provider: SourceProvider;
  /** URL o identificador consultado (MBID, QID con declaración). */
  reference: string;
  /** Host o medio. Sin él no se puede probar independencia. */
  publisher?: string;
  value: DateValue;
  aspect?: SourceAspect;
  /** Wikidata: la declaración tiene referencias. */
  referenced?: boolean;
  retrievedAt: string;
  /**
   * `collector`: la trajo un proceso automático y otra observación del mismo proveedor y aspecto la
   * reemplaza. `manual` (o sin dato): la citó Mati y ningún proceso la quita.
   */
  origin?: 'collector' | 'manual';
}

/** Campos que Mati corrigió a mano: la recopilación ya no los pisa. */
export type LockedField = 'label' | 'date' | 'recurrence' | 'entities' | 'mourning';

export interface Entities {
  artistIds: string[];
  workIds: string[];
  musicbrainz: string[];
  wikidata: string[];
  releaseGroupMbid?: string;
}

export interface PriorityDecision {
  level: Priority;
  basis: 'rule' | 'mati';
  rule: string;
  /** Valoración editorial que las reglas no resuelven y queda para Mati. */
  question?: 'core-membership';
}

export interface CheckResult {
  at: string;
  outcome: 'confirmed' | 'contradicted' | 'unavailable' | 'insufficient';
  detail?: string;
}

export interface Ephemeris {
  id: string;
  identity: string;
  kind: EphemerisKind;
  /** Descripción breve para Mati; nunca datos de Spotify. */
  label: string;
  month?: number;
  day?: number;
  /** Año del acontecimiento original, no de su ocurrencia. */
  year?: number;
  precision: Precision;
  recurrence: Recurrence;
  entities: Entities;
  sources: EphemerisSource[];
  status: EphemerisStatus;
  /** `mati`: la decidió Mati y ningún proceso automático la cambia. */
  statusBasis: 'automatic' | 'mati';
  reviewReasons: string[];
  /** Duelo o memoria: solo Mati la verifica. */
  mourning: boolean;
  /** Prioridad por año editorial: el acontecimiento es uno, sus ocurrencias son varias. */
  priorities: Record<string, PriorityDecision>;
  verifiedAt?: string;
  reviewAfter?: IsoDate;
  lastCheck?: CheckResult;
  origin: 'collector' | 'manual';
  /** Lo que Mati corrigió; una observación posterior solo suma evidencia nueva. */
  lockedFields?: LockedField[];
  /** Claves de fuentes que Mati quitó: la recopilación no las vuelve a agregar. */
  dismissedSources?: string[];
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface Occurrence {
  ephemerisId: string;
  date: IsoDate;
  editorialYear: number;
  /** Años desde el acontecimiento original, si se conoce. */
  anniversary?: number;
}

export type EphemerisErrorCode = 'INVALID' | 'EVIDENCE_INSUFFICIENT' | 'INVALID_TRANSITION';

export class EphemerisDomainError extends Error {
  readonly code: EphemerisErrorCode;
  readonly problems: string[];

  constructor(code: EphemerisErrorCode, message: string, problems: string[] = []) {
    super(message);
    this.name = 'EphemerisDomainError';
    this.code = code;
    this.problems = problems;
  }
}

const invalid = (message: string): never => {
  throw new EphemerisDomainError('INVALID', message);
};

const ARTIST_ID = /^art_[A-Za-z0-9_-]+$/;
const WORK_ID = /^wrk_[A-Za-z0-9_-]+$/;
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const QID = /^Q\d+$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,58})[a-z0-9]$/;

export interface Subject {
  kind: EphemerisKind;
  artistId?: string;
  workId?: string;
  releaseGroupMbid?: string;
  wikidata?: string;
  slug?: string;
}

/** Clave natural de deduplicación. Sujeto canónico del catálogo, nunca un nombre. */
export function identityOf(subject: Subject): string {
  const { kind } = subject;
  switch (kind) {
    case 'birth':
    case 'death':
      if (!subject.artistId || !ARTIST_ID.test(subject.artistId)) {
        return invalid(`${kind} necesita un artista canónico (art_…)`);
      }
      return `${kind}|${subject.artistId}`;
    case 'work-anniversary':
      if (!subject.workId || !WORK_ID.test(subject.workId)) {
        return invalid('work-anniversary necesita una obra canónica (wrk_…)');
      }
      return `work|${subject.workId}|release`;
    case 'album-anniversary':
      if (subject.releaseGroupMbid && MBID.test(subject.releaseGroupMbid)) {
        return `album|mbrg:${subject.releaseGroupMbid}`;
      }
      if (subject.wikidata && QID.test(subject.wikidata)) return `album|wd:${subject.wikidata}`;
      return invalid('album-anniversary necesita un release group de MusicBrainz o un ítem QID');
    default:
      if (!subject.slug || !SLUG.test(subject.slug)) {
        return invalid(`${kind} necesita un slug [a-z0-9-] de 3 a 60 caracteres`);
      }
      return `${kind}|${subject.slug}`;
  }
}

export const ephemerisId = (identity: string) =>
  `eph_${createHash('sha256').update(identity).digest('base64url').slice(0, 16)}`;

const pad = (n: number | undefined) => String(n ?? 0).padStart(2, '0');

/** `MM-DD#<id>`; sin día `MM-00`, sin mes `00-00`. Nunca se inventa una fecha. */
export function sortKeyOf(eph: Pick<Ephemeris, 'id' | 'month' | 'day' | 'precision'>): string {
  const month = eph.precision === 'year' ? 0 : eph.month;
  const day = eph.precision === 'day' ? eph.day : 0;
  return `${pad(month)}-${pad(day)}#${eph.id}`;
}

const daysInMonth = (year: number, month: number) =>
  new Date(Date.UTC(year, month, 0)).getUTCDate();

/** Valida la fecha del acontecimiento según su precisión. */
export function dateProblems(value: DateValue & { recurrence?: Recurrence }): string[] {
  const problems: string[] = [];
  const { year, month, day, precision } = value;
  if (year !== undefined && (!Number.isInteger(year) || year < 1 || year > 9999)) {
    problems.push('year');
  }
  if (precision === 'year') {
    if (year === undefined) problems.push('year');
    if (month !== undefined || day !== undefined) problems.push('precision');
  }
  if (precision === 'month' || precision === 'day') {
    if (month === undefined || !Number.isInteger(month) || month < 1 || month > 12) {
      problems.push('month');
    }
  }
  if (precision === 'month' && day !== undefined) problems.push('precision');
  if (precision === 'day') {
    const max = month ? daysInMonth(year ?? 2028, month) : 31;
    if (day === undefined || !Number.isInteger(day) || day < 1 || day > max) problems.push('day');
  }
  if (value.recurrence === 'once' && (year === undefined || precision !== 'day')) {
    problems.push('once-needs-full-date');
  }
  return problems;
}

const isLeap = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/**
 * Ocurrencias concretas entre dos fechas (inclusive). Solo con precisión de día. El 29/2 anual
 * no ocurre en años no bisiestos: no se elige otra fecha por Mati.
 */
export function occurrencesBetween(eph: Ephemeris, from: IsoDate, to: IsoDate): Occurrence[] {
  if (eph.precision !== 'day' || eph.month === undefined || eph.day === undefined) return [];
  const first = Number(from.slice(0, 4));
  const last = Number(to.slice(0, 4));
  const years =
    eph.recurrence === 'once'
      ? eph.year !== undefined && eph.year >= first && eph.year <= last
        ? [eph.year]
        : []
      : Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const result: Occurrence[] = [];
  for (const year of years) {
    if (eph.month === 2 && eph.day === 29 && !isLeap(year)) continue;
    const date = `${year}-${pad(eph.month)}-${pad(eph.day)}`;
    if (date < from || date > to) continue;
    if (eph.recurrence === 'once') {
      result.push({ ephemerisId: eph.id, date, editorialYear: year });
      continue;
    }
    if (eph.year !== undefined && year <= eph.year) continue;
    result.push({
      ephemerisId: eph.id,
      date,
      editorialYear: year,
      ...(eph.year !== undefined && { anniversary: year - eph.year }),
    });
  }
  return result;
}

/** 10, 20, 25, 30, 40, 50 y múltiplos (política 1.2, §5). */
export const isRoundAnniversary = (n: number) =>
  Number.isInteger(n) && n >= 10 && (n % 10 === 0 || n % 25 === 0);

/**
 * Prioridad de la ocurrencia de un año editorial. P0 nunca es automática. Si la relevancia depende
 * de una valoración que las reglas no resuelven (pertenencia al núcleo), se deja para Mati.
 */
export function classify(
  eph: Ephemeris,
  editorialYear: number,
  context: { core?: boolean },
): PriorityDecision | undefined {
  const decided = eph.priorities[String(editorialYear)];
  if (decided?.basis === 'mati') return decided;
  if (MANUAL_KINDS.includes(eph.kind) || eph.year === undefined) return undefined;
  const anniversary = editorialYear - eph.year;
  if (anniversary <= 0) return undefined;
  if (!isRoundAnniversary(anniversary)) {
    return { level: 'P3', basis: 'rule', rule: 'non-round-anniversary' };
  }
  if (context.core === true) return { level: 'P1', basis: 'rule', rule: 'round-anniversary-core' };
  return {
    level: 'P2',
    basis: 'rule',
    rule: 'round-anniversary',
    ...(context.core === undefined && { question: 'core-membership' as const }),
  };
}

const COUNTED_ASPECTS = new Set<SourceAspect | undefined>([undefined, 'original-release', 'event']);
/** Solo una fuente que dice fechar el hecho original puede contradecirlo; sin aspecto, no. */
const CONTRADICTING_ASPECTS = new Set<SourceAspect | undefined>(['original-release', 'event']);
const FIELDS = ['year', 'month', 'day'] as const;
const fieldsOf = (precision: Precision) =>
  precision === 'day' ? FIELDS : precision === 'month' ? FIELDS.slice(0, 2) : FIELDS.slice(0, 1);
const RANK: Record<Precision, number> = { year: 0, month: 1, day: 2 };

/** La fuente afirma el valor del registro con, al menos, su precisión. */
function confirms(eph: Ephemeris, source: EphemerisSource) {
  if (RANK[source.value.precision] < RANK[eph.precision]) return false;
  return fieldsOf(eph.precision).every(
    (field) => eph[field] === undefined || source.value[field] === eph[field],
  );
}

/** Dos valores se contradicen en lo que ambos afirman. */
function contradicts(eph: Ephemeris, source: EphemerisSource) {
  const common =
    RANK[source.value.precision] < RANK[eph.precision] ? source.value.precision : eph.precision;
  return fieldsOf(common).some(
    (field) =>
      eph[field] !== undefined &&
      source.value[field] !== undefined &&
      source.value[field] !== eph[field],
  );
}

/** URL http(s) de la referencia, si lo es. */
function urlOf(reference: string): URL | undefined {
  try {
    const url = new URL(reference.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

const stripWww = (host: string) => host.toLowerCase().replace(/^www\./, '');

/** Misma cita aunque cambie el esquema, la consulta, el fragmento o la barra final. */
export function normalizeReference(reference: string): string {
  const url = urlOf(reference);
  const plain = url
    ? `${stripWww(url.hostname)}${url.port ? `:${url.port}` : ''}${url.pathname}`
    : reference.trim();
  return plain.replace(/\/+$/, '').toLowerCase();
}

/** El medio sale del host de la referencia; el texto libre solo si la referencia no es una URL. */
export function publisherOf(source: Pick<EphemerisSource, 'reference' | 'publisher'>) {
  const url = urlOf(source.reference);
  if (url) return stripWww(url.hostname);
  const publisher = source.publisher?.trim();
  return publisher ? stripWww(publisher) : undefined;
}

/**
 * Motivos por los que el registro no alcanza para `verified`. Vacío = evidencia suficiente.
 * Con entidad: MusicBrainz y Wikidata confirman y ninguna contradice. Manuales: una fuente oficial
 * o dos independientes (otro medio, otra referencia, ninguna red social).
 */
export function evidenceProblems(eph: Ephemeris, actor: Actor): string[] {
  const problems: string[] = [];
  const counted = eph.sources.filter((s) => COUNTED_ASPECTS.has(s.aspect) && s.reference.trim());
  if (MANUAL_KINDS.includes(eph.kind)) {
    const usable = counted.filter((s) => s.provider !== 'social' && confirms(eph, s));
    if (!usable.some((s) => s.provider === 'official')) {
      const independent = usable.filter((s) => s.provider !== 'editorial');
      const known = independent.filter((s) => publisherOf(s));
      const publishers = new Set(known.map(publisherOf));
      const references = new Set(known.map((s) => normalizeReference(s.reference)));
      if (Math.min(publishers.size, references.size) < 2) {
        problems.push(
          independent.some((s) => !publisherOf(s))
            ? 'independence-unknown'
            : 'insufficient-independent-sources',
        );
      }
    }
  } else {
    const providers = counted.filter(
      (s) => s.provider === 'musicbrainz' || s.provider === 'wikidata',
    );
    if (providers.some((s) => CONTRADICTING_ASPECTS.has(s.aspect) && contradicts(eph, s))) {
      problems.push('sources-disagree');
    }
    const confirmed = new Set(providers.filter((s) => confirms(eph, s)).map((s) => s.provider));
    const official = counted.some((s) => s.provider === 'official' && confirms(eph, s));
    if (
      !(confirmed.has('musicbrainz') && confirmed.has('wikidata')) &&
      !(actor === 'mati' && official)
    ) {
      problems.push('missing-source');
    }
  }
  if (eph.mourning && actor !== 'mati') problems.push('mourning');
  return problems;
}

const ALLOWED: Record<EphemerisStatus, EphemerisStatus[]> = {
  pending: ['verified', 'rejected'],
  verified: ['pending', 'rejected'],
  rejected: ['pending'],
};

/**
 * Cambio de estado. Rechazar y reabrir un rechazo son decisiones de Mati; un proceso automático
 * nunca cambia una decisión de Mati. `verified` exige evidencia suficiente para el actor.
 */
export function transition(
  eph: Ephemeris,
  to: EphemerisStatus,
  { actor, now, reason }: { actor: Actor; now: Date; reason?: string },
): Ephemeris {
  if (!ALLOWED[eph.status].includes(to)) {
    throw new EphemerisDomainError('INVALID_TRANSITION', `No se pasa de ${eph.status} a ${to}`);
  }
  if (
    actor !== 'mati' &&
    (eph.statusBasis === 'mati' || to === 'rejected' || eph.status === 'rejected')
  ) {
    throw new EphemerisDomainError(
      'INVALID_TRANSITION',
      'Solo Mati rechaza, reabre o cambia una decisión suya',
    );
  }
  const at = now.toISOString();
  const rest = { ...eph };
  delete rest.verifiedAt;
  delete rest.reviewAfter;
  if (to === 'verified') {
    const problems = evidenceProblems(eph, actor);
    if (problems.length > 0) {
      throw new EphemerisDomainError(
        'EVIDENCE_INSUFFICIENT',
        `La evidencia no alcanza: ${problems.join(', ')}`,
        problems,
      );
    }
    return {
      ...rest,
      status: 'verified',
      statusBasis: actor === 'mati' ? 'mati' : 'automatic',
      reviewReasons: [],
      verifiedAt: at,
      reviewAfter: addDays(at.slice(0, 10), REVIEW_AFTER_DAYS),
      updatedAt: at,
    };
  }
  return {
    ...rest,
    status: to,
    statusBasis: actor === 'mati' ? 'mati' : 'automatic',
    reviewReasons:
      to === 'pending' && reason ? unique([...eph.reviewReasons, reason]) : eph.reviewReasons,
    updatedAt: at,
  };
}

const unique = (values: string[]) => [...new Set(values)];

/**
 * Resultado de una reverificación. Solo una contradicción confirmada invalida, y solo si la
 * verificación fue automática; una decisión de Mati queda y se marca para su revisión.
 */
export function applyCheck(
  eph: Ephemeris,
  check: Omit<CheckResult, 'at'>,
  now: Date,
): { next: Ephemeris; lostValidity: boolean } {
  const at = now.toISOString();
  const lastCheck: CheckResult = { at, ...check };
  const base = { ...eph, lastCheck, updatedAt: at };
  // Una confirmación cuyas fuentes contradicen el registro no lo renueva: cuenta como contradicción.
  if (
    check.outcome === 'confirmed' &&
    evidenceProblems(eph, eph.statusBasis === 'mati' ? 'mati' : 'system').includes(
      'sources-disagree',
    )
  ) {
    return applyCheck(eph, { outcome: 'contradicted', detail: 'sources-disagree' }, now);
  }
  if (check.outcome === 'confirmed' && eph.status === 'verified') {
    return {
      next: {
        ...base,
        verifiedAt: at,
        reviewAfter: addDays(at.slice(0, 10), REVIEW_AFTER_DAYS),
        reviewReasons: eph.reviewReasons.filter(
          (r) => r !== 'contradicted' && r !== 'recheck-insufficient',
        ),
      },
      lostValidity: false,
    };
  }
  if (check.outcome === 'contradicted') {
    if (eph.status === 'verified' && eph.statusBasis === 'automatic') {
      const next = transition(base, 'pending', { actor: 'system', now, reason: 'contradicted' });
      return { next, lostValidity: true };
    }
    return {
      next: { ...base, reviewReasons: unique([...eph.reviewReasons, 'contradicted']) },
      lostValidity: false,
    };
  }
  if (check.outcome === 'insufficient') {
    return {
      next: { ...base, reviewReasons: unique([...eph.reviewReasons, 'recheck-insufficient']) },
      lostValidity: false,
    };
  }
  return { next: base, lostValidity: false };
}

export type ExceptionProblem =
  'not-verified' | 'no-occurrence' | 'priority' | 'kind' | 'evidence' | 'unrelated';

/**
 * Si el registro respalda una excepción en esa fecha. E-1: efeméride P1. E-2: noticia P0 u
 * oportunidad editorial. Ambas: verificada, con evidencia suficiente y ocurrencia exacta. Si se
 * informa la canción y el registro tiene entidades, la canción debe estar entre ellas.
 */
export function exceptionSupport(
  eph: Ephemeris,
  kind: 'E-1' | 'E-2',
  date: IsoDate,
  song?: { artistId?: string; workId?: string },
): { ok: boolean; problems: ExceptionProblem[] } {
  const problems: ExceptionProblem[] = [];
  if (eph.status !== 'verified') problems.push('not-verified');
  const occurrence = occurrencesBetween(eph, date, date)[0];
  if (!occurrence) problems.push('no-occurrence');
  const year = Number(date.slice(0, 4));
  const level = classify(eph, year, {})?.level;
  if (kind === 'E-1') {
    if (MANUAL_KINDS.includes(eph.kind) && eph.kind !== 'argentine-date') problems.push('kind');
    if (level !== 'P1') problems.push('priority');
  } else {
    const news = eph.kind === 'music-event' || eph.kind === 'death';
    if (eph.kind !== 'editorial-opportunity' && !(news && level === 'P0'))
      problems.push('priority');
  }
  if (evidenceProblems(eph, eph.statusBasis === 'mati' ? 'mati' : 'system').length > 0) {
    problems.push('evidence');
  }
  const { artistIds, workIds } = eph.entities;
  if (song && (artistIds.length > 0 || workIds.length > 0)) {
    const related =
      (song.artistId !== undefined && artistIds.includes(song.artistId)) ||
      (song.workId !== undefined && workIds.includes(song.workId));
    if (!related) problems.push('unrelated');
  }
  return { ok: problems.length === 0, problems: [...new Set(problems)] };
}

export const EPHEMERIS_EVENT_ACTIONS = [
  'ephemeris-recorded',
  'ephemeris-updated',
  'ephemeris-verified',
  'ephemeris-rejected',
  'ephemeris-reopened',
  'ephemeris-checked',
  'ephemeris-prioritized',
] as const;
export type EphemerisEventAction = (typeof EPHEMERIS_EVENT_ACTIONS)[number];

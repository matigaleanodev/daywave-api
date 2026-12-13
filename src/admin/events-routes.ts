import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { Command, Outcome } from '../editorial/service.ts';
import {
  dateProblems,
  EPHEMERIS_ID_PATTERN,
  EPHEMERIS_KINDS,
  EphemerisDomainError,
  identityOf,
  MAX_LABEL_LENGTH,
  PRIORITIES,
  SOURCE_PROVIDERS,
  type DateValue,
  type EphemerisKind,
  type EphemerisStatus,
  type Precision,
  type Priority,
  type Recurrence,
  type SourceAspect,
  type SourceProvider,
  type Subject,
} from '../ephemeris/model.ts';
import { addDays, type IsoDate } from '../shared/dates.ts';
import { AdminError, invalidBody, invalidPath, invalidQuery, notImplemented } from './errors.ts';
import { adminData, adminOutcome } from './http.ts';
import {
  DECISION_FIELDS,
  EPHEMERIS_ID_FIELD,
  VERSION_FIELD,
  commandOf,
  pathDate,
  queryChoice,
  queryDate,
  readBody,
  readQuery,
  type Parsed,
} from './validation.ts';

/*
 * Efemérides y reservas de fecha (sesión 08). La API solo traduce HTTP y valida la forma: la
 * verificación, la clasificación, las reservas y sus reglas viven en los casos de uso. Ninguna
 * de estas rutas existe en la API pública.
 */

export const EPHEMERIS_STATUSES = ['pending', 'verified', 'rejected'] as const;
const PRECISIONS = ['day', 'month', 'year'] as const satisfies readonly Precision[];
const RECURRENCES = ['annual', 'once'] as const satisfies readonly Recurrence[];
/** Fuentes que se citan con una URL pública (las de proveedores pueden ser un MBID o un QID). */
const URL_PROVIDERS = new Set<SourceProvider>(['official', 'reference', 'press', 'social']);

/** Fuente citada a mano; la fecha que afirma es la del registro y el instante lo pone el servidor. */
export interface ManualSource {
  provider: SourceProvider;
  reference: string;
  publisher?: string;
  aspect?: SourceAspect;
}

export interface PriorityInput {
  level: Priority;
  /** Año editorial de la ocurrencia: la prioridad es por ocurrencia, no por acontecimiento. */
  year: number;
}

/** Alta manual: mismo modelo EPH que la recopilación. El estado lo decide el dominio. */
export interface ManualEphemerisInput {
  kind: EphemerisKind;
  label: string;
  /** Sujeto que da la identidad: catálogo para nacimientos, muertes y obras; slug para manuales. */
  subject: Omit<Subject, 'kind'>;
  month?: number;
  day?: number;
  year?: number;
  precision: Precision;
  recurrence: Recurrence;
  priority?: PriorityInput;
  artistIds?: string[];
  workIds?: string[];
  sources: ManualSource[];
  /** Duelo o memoria: solo Mati la verifica. */
  mourning?: boolean;
}

/** Corrección: nunca cambia la identidad ni el estado; esos tienen sus propias órdenes. */
export interface EphemerisPatch {
  label?: string;
  date?: DateValue;
  priority?: PriorityInput;
  artistIds?: string[];
  workIds?: string[];
  /** Fuentes que se agregan; las existentes no se borran (procedencia). */
  addSources?: ManualSource[];
  mourning?: boolean;
}

export interface EphemerisFilter {
  /** Ocurrencias dentro de ese tramo de fechas editoriales. */
  range?: { from: IsoDate; to: IsoDate };
  kind?: EphemerisKind;
  priority?: Priority;
  status?: EphemerisStatus;
  artistId?: string;
  workId?: string;
}

/**
 * Casos de uso de efemérides que la API necesita (hilos 1 a 3). Las escrituras devuelven un
 * `Outcome` y fallan con `EditorialError`, que la API ya traduce a su contrato.
 */
export interface AdminEphemerides {
  list(filter: EphemerisFilter): Promise<unknown[]>;
  /** Registro con fuentes, evidencia, historial y reservas que lo usan; `null` si no existe. */
  get(id: string): Promise<unknown>;
  register(input: ManualEphemerisInput, command: Command): Promise<Outcome<unknown>>;
  update(
    id: string,
    patch: EphemerisPatch,
    expectedVersion: number,
    command: Command,
  ): Promise<Outcome<unknown>>;
  verify(
    id: string,
    input: { expectedVersion: number; evidence?: string },
    command: Command,
  ): Promise<Outcome<unknown>>;
  reject(
    id: string,
    input: { expectedVersion: number },
    command: Command,
  ): Promise<Outcome<unknown>>;
  /** Vuelve a pendiente una decisión anterior (verificada o rechazada). */
  reopen(
    id: string,
    input: { expectedVersion: number },
    command: Command,
  ): Promise<Outcome<unknown>>;
  /** Reverificación acotada: consulta fuera de la transacción y confirma con la versión. */
  reverify(
    id: string,
    input: { expectedVersion: number },
    command: Command,
  ): Promise<Outcome<unknown>>;
  collectionStatus(): Promise<unknown>;
  reservations(range: { from: IsoDate; to: IsoDate }): Promise<unknown[]>;
  reserve(
    date: IsoDate,
    ephemerisId: string,
    input: { expectedVersion: number },
    command: Command,
  ): Promise<Outcome<unknown>>;
  release(
    date: IsoDate,
    input: { expectedVersion: number; expectedEphemerisId?: string },
    command: Command,
  ): Promise<Outcome<unknown>>;
}

type Handler = (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>;

/** Un listado cubre a lo sumo el horizonte de recopilación (90 días) con margen. */
const MAX_RANGE_DAYS = 92;
const MIN_YEAR = 1000;
const MAX_YEAR = 2999;
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const catalogId = (prefix: 'art' | 'wrk') =>
  ({ kind: 'string', max: 100, pattern: new RegExp(`^${prefix}_[A-Za-z0-9_-]{1,96}$`) }) as const;
const ARTIST_ID = catalogId('art');
const WORK_ID = catalogId('wrk');

const SOURCES = {
  kind: 'objects',
  minItems: 1,
  maxItems: 10,
  unique: 'reference',
  fields: {
    provider: { kind: 'string', max: 20, required: true },
    reference: { kind: 'string', max: 500, required: true },
    publisher: { kind: 'string', max: 200 },
    aspect: { kind: 'string', max: 20 },
  },
} as const;

const PRIORITY = {
  kind: 'object',
  fields: {
    level: { kind: 'string', max: 2, required: true },
    year: { kind: 'integer', min: MIN_YEAR, max: MAX_YEAR, required: true },
  },
} as const;

const DATE_FIELDS = {
  month: { kind: 'integer', min: 1, max: 12 },
  day: { kind: 'integer', min: 1, max: 31 },
  year: { kind: 'integer', min: MIN_YEAR, max: MAX_YEAR },
  precision: { kind: 'string', max: 10, required: true },
} as const;

const CONTENT_FIELDS = {
  label: { kind: 'string', max: MAX_LABEL_LENGTH },
  priority: PRIORITY,
  artistIds: { kind: 'ids', maxItems: 10 },
  workIds: { kind: 'ids', maxItems: 10 },
  mourning: { kind: 'boolean' },
} as const;

const SOURCE_ASPECTS = [
  'original-release',
  'reissue',
  'recording',
  'country-release',
  'event',
  'announcement',
] as const satisfies readonly SourceAspect[];

function choice<const T extends string>(name: string, value: string, choices: readonly T[]): T {
  if (!(choices as readonly string[]).includes(value)) {
    throw invalidBody(`${name} must be one of ${choices.join(', ')}`);
  }
  return value as T;
}

function entities(name: string, ids: string[] | undefined, spec: typeof ARTIST_ID) {
  for (const id of ids ?? []) {
    if (!spec.pattern.test(id)) throw invalidBody(`${name} must contain catalog identifiers`);
  }
  return ids;
}

/**
 * Una fuente citada por URL va en `https` y sin credenciales: se guarda como evidencia y se
 * muestra a Mati. Una red social se acepta como dato, pero el dominio no la cuenta para verificar.
 */
function sources(list: Parsed<typeof SOURCES.fields>[] | undefined): ManualSource[] | undefined {
  return list?.map(({ provider, reference, publisher, aspect }) => {
    const kind = choice('sources[].provider', provider, SOURCE_PROVIDERS);
    if (URL_PROVIDERS.has(kind)) {
      const parsed = URL.parse(reference);
      if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        throw invalidBody('sources[].reference must be an https URL for that provider');
      }
    }
    return {
      provider: kind,
      reference,
      ...(publisher !== undefined && { publisher }),
      ...(aspect !== undefined && { aspect: choice('sources[].aspect', aspect, SOURCE_ASPECTS) }),
    };
  });
}

function priority(value: Parsed<typeof PRIORITY.fields> | undefined): PriorityInput | undefined {
  return value && { level: choice('priority.level', value.level, PRIORITIES), year: value.year };
}

/** Contenido común del alta y de la corrección, ya validado y sin campos ausentes. */
function content(body: Parsed<typeof CONTENT_FIELDS>) {
  const artistIds = entities('artistIds', body.artistIds, ARTIST_ID);
  const workIds = entities('workIds', body.workIds, WORK_ID);
  const level = priority(body.priority);
  return {
    ...(body.label !== undefined && { label: body.label }),
    ...(level !== undefined && { priority: level }),
    ...(artistIds !== undefined && { artistIds }),
    ...(workIds !== undefined && { workIds }),
    ...(body.mourning !== undefined && { mourning: body.mourning }),
  };
}

/**
 * La precisión manda (reglas del dominio, `dateProblems`): sin día no se inventa un día, sin mes
 * no se inventa un mes; una ocurrencia única necesita la fecha completa; el 29/2 solo en bisiesto.
 */
function dateValue(body: Parsed<typeof DATE_FIELDS>, recurrence?: Recurrence): DateValue {
  const value: DateValue = {
    precision: choice('precision', body.precision, PRECISIONS),
    ...(body.month !== undefined && { month: body.month }),
    ...(body.day !== undefined && { day: body.day }),
    ...(body.year !== undefined && { year: body.year }),
  };
  const problems = dateProblems({ ...value, ...(recurrence && { recurrence }) });
  if (problems.length > 0) throw invalidBody(`Invalid date: ${problems.join(', ')}`);
  return value;
}

/** Sujeto de la identidad según el tipo: catálogo, release group o slug; nunca un nombre. */
function subjectOf(
  kind: EphemerisKind,
  body: {
    slug?: string | undefined;
    artistId?: string | undefined;
    workId?: string | undefined;
    releaseGroupMbid?: string | undefined;
    wikidata?: string | undefined;
  },
): Omit<Subject, 'kind'> {
  const subject = {
    ...(body.slug !== undefined && { slug: body.slug }),
    ...(body.artistId !== undefined && { artistId: body.artistId }),
    ...(body.workId !== undefined && { workId: body.workId }),
    ...(body.releaseGroupMbid !== undefined && { releaseGroupMbid: body.releaseGroupMbid }),
    ...(body.wikidata !== undefined && { wikidata: body.wikidata }),
  };
  try {
    identityOf({ kind, ...subject });
  } catch (error) {
    if (error instanceof EphemerisDomainError) throw invalidBody(error.message);
    throw error;
  }
  return subject;
}

function range(query: Record<string, string | undefined>, required: boolean) {
  const from = queryDate(query, 'from');
  const to = queryDate(query, 'to');
  if (from === undefined && to === undefined && !required) return undefined;
  if (from === undefined) throw invalidQuery('from', 'is required');
  if (to === undefined) throw invalidQuery('to', 'is required');
  if (from > to) throw invalidQuery('to', 'must not be before from');
  if (addDays(from, MAX_RANGE_DAYS - 1) < to) {
    throw invalidQuery('to', `the range allows at most ${MAX_RANGE_DAYS} days`);
  }
  return { from, to };
}

function ephemerisPath(event: APIGatewayProxyEventV2): string {
  const value = event.pathParameters?.id;
  if (value === undefined || !EPHEMERIS_ID_PATTERN.test(value)) {
    throw invalidPath('id', 'must identify an ephemeris');
  }
  return value;
}

function queryEntity(
  query: Record<string, string | undefined>,
  name: string,
  spec: typeof ARTIST_ID,
) {
  const value = query[name];
  if (value !== undefined && !spec.pattern.test(value)) {
    throw invalidQuery(name, 'must be a catalog identifier');
  }
  return value;
}

const DECISION = { ...DECISION_FIELDS, expectedVersion: VERSION_FIELD } as const;
const SUBJECT_FIELDS = {
  slug: { kind: 'string', max: 60 },
  artistId: ARTIST_ID,
  workId: WORK_ID,
  releaseGroupMbid: { kind: 'string', max: 36, pattern: MBID },
  wikidata: { kind: 'string', max: 20, pattern: /^Q\d{1,15}$/ },
} as const;

/** Rutas de efemérides y reservas, con la misma forma de respuesta que el resto de la API. */
export function ephemerisHandlers(
  ephemerides: AdminEphemerides | undefined,
): Record<string, Handler> {
  const use = () => {
    if (!ephemerides) throw notImplemented('Ephemerides');
    return ephemerides;
  };
  const decision =
    (action: 'reject' | 'reopen' | 'reverify'): Handler =>
    async (event) => {
      const id = ephemerisPath(event);
      const body = readBody(event, DECISION);
      return adminOutcome(
        event,
        await use()[action](id, { expectedVersion: body.expectedVersion }, commandOf(event, body)),
      );
    };

  return {
    'GET /events': async (event) => {
      const query = readQuery(event, [
        'from',
        'to',
        'kind',
        'priority',
        'status',
        'artistId',
        'workId',
      ]);
      const dates = range(query, false);
      const kind = queryChoice(query, 'kind', EPHEMERIS_KINDS);
      const level = queryChoice(query, 'priority', PRIORITIES);
      const status = queryChoice(query, 'status', EPHEMERIS_STATUSES);
      const artistId = queryEntity(query, 'artistId', ARTIST_ID);
      const workId = queryEntity(query, 'workId', WORK_ID);
      const filter: EphemerisFilter = {
        ...(dates && { range: dates }),
        ...(kind && { kind }),
        ...(level && { priority: level }),
        ...(status && { status }),
        ...(artistId && { artistId }),
        ...(workId && { workId }),
      };
      return adminData(event, await use().list(filter));
    },
    'GET /events/collection': async (event) => {
      readQuery(event, []);
      return adminData(event, await use().collectionStatus());
    },
    'GET /events/{id}': async (event) => {
      readQuery(event, []);
      const record = await use().get(ephemerisPath(event));
      if (record === null || record === undefined) {
        throw new AdminError('NOT_FOUND', 404, 'Ephemeris not found');
      }
      return adminData(event, record);
    },
    'POST /events': async (event) => {
      const body = readBody(event, {
        ...DECISION_FIELDS,
        ...CONTENT_FIELDS,
        ...SUBJECT_FIELDS,
        ...DATE_FIELDS,
        kind: { kind: 'string', max: 30, required: true },
        label: { ...CONTENT_FIELDS.label, required: true },
        recurrence: { kind: 'string', max: 10, required: true },
        sources: { ...SOURCES, required: true },
      });
      const kind = choice('kind', body.kind, EPHEMERIS_KINDS);
      const recurrence = choice('recurrence', body.recurrence, RECURRENCES);
      const { label, ...rest } = content(body);
      const input: ManualEphemerisInput = {
        kind,
        label: label ?? body.label,
        subject: subjectOf(kind, body),
        ...dateValue(body, recurrence),
        recurrence,
        ...rest,
        sources: sources(body.sources)!,
      };
      const result = await use().register(input, commandOf(event, body));
      return { ...adminOutcome(event, result), statusCode: result.dryRun ? 200 : 201 };
    },
    'PATCH /events/{id}': async (event) => {
      const id = ephemerisPath(event);
      const { expectedVersion, date, addSources, ...body } = readBody(event, {
        ...DECISION,
        ...CONTENT_FIELDS,
        date: { kind: 'object', fields: DATE_FIELDS },
        addSources: SOURCES,
      });
      const added = sources(addSources);
      const patch: EphemerisPatch = {
        ...content(body),
        ...(date !== undefined && { date: dateValue(date) }),
        ...(added !== undefined && { addSources: added }),
      };
      if (Object.keys(patch).length === 0) throw invalidBody('Nothing to change');
      return adminOutcome(
        event,
        await use().update(id, patch, expectedVersion, commandOf(event, body)),
      );
    },
    'POST /events/{id}/verify': async (event) => {
      const id = ephemerisPath(event);
      const body = readBody(event, { ...DECISION, evidence: { kind: 'string', max: 1000 } });
      return adminOutcome(
        event,
        await use().verify(
          id,
          {
            expectedVersion: body.expectedVersion,
            ...(body.evidence !== undefined && { evidence: body.evidence }),
          },
          commandOf(event, body),
        ),
      );
    },
    'POST /events/{id}/reject': decision('reject'),
    'POST /events/{id}/reopen': decision('reopen'),
    'POST /events/{id}/reverify': decision('reverify'),
    'GET /reservations': async (event) => {
      const query = readQuery(event, ['from', 'to']);
      return adminData(event, await use().reservations(range(query, true)!));
    },
    'PUT /days/{date}/reservation': async (event) => {
      const date = pathDate(event);
      const body = readBody(event, {
        ...DECISION,
        ephemerisId: { ...EPHEMERIS_ID_FIELD, required: true },
      });
      return adminOutcome(
        event,
        await use().reserve(
          date,
          body.ephemerisId,
          { expectedVersion: body.expectedVersion },
          commandOf(event, body),
        ),
      );
    },
    'DELETE /days/{date}/reservation': async (event) => {
      const date = pathDate(event);
      const body = readBody(event, { ...DECISION, expectedEphemerisId: EPHEMERIS_ID_FIELD });
      return adminOutcome(
        event,
        await use().release(
          date,
          {
            expectedVersion: body.expectedVersion,
            ...(body.expectedEphemerisId !== undefined && {
              expectedEphemerisId: body.expectedEphemerisId,
            }),
          },
          commandOf(event, body),
        ),
      );
    },
  };
}

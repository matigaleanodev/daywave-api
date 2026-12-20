import type { CatalogRepository } from '../catalog/repository.ts';
import type { Resolver } from '../catalog/resolve.ts';
import type { CorrectableField } from '../catalog/service.ts';
import type { Route } from '@middy/http-router';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ALERT_LEVELS, type AlertService } from '../editorial/alerts.ts';
import { BANK_SIZE } from '../editorial/bank.ts';
import type { Command, EditorialService, Outcome } from '../editorial/service.ts';
import type { EditorialException, Veto } from '../editorial/types.ts';
import { EXTRA_ID, instantOf, UTC_INSTANT } from '../api/extras.ts';
import { addDays, isIsoDate, type IsoDate } from '../shared/dates.ts';
import { AdminError, invalidBody, invalidPath, invalidQuery, notImplemented } from './errors.ts';
import { ephemerisHandlers, type AdminEphemerides } from './events-routes.ts';
import { adminData, adminOutcome } from './http.ts';
import { ADMIN_ROUTES, adminPath, type AdminMethod } from './route-table.ts';
import {
  EPHEMERIS_ID_FIELD,
  COMMAND_FIELDS,
  commandOf,
  DECISION_FIELDS,
  ID_FIELD,
  VERSION_FIELD,
  pathChoice,
  pathDate,
  pathId,
  queryChoice,
  queryDate,
  queryId,
  queryInteger,
  readBody,
  readJsonBody,
  readQuery,
} from './validation.ts';
import { containsLegacyReference } from '../editorial/identification.ts';
import { isToleratedReason, TOLERABLE_REASONS } from '../links/playback.ts';

/** Respuesta 400 a cualquier ID, URI o URL de Spotify en el cuerpo. */
const SPOTIFY_POLICY_MESSAGE =
  'Spotify IDs, URIs and URLs are not accepted: Daywave does not store Spotify data (zero persistence policy). Send identification (verified|accepted) and tolerate instead';
import { withProtection, type ProtectionReader } from '../editorial/x-schedule.ts';

/** Banco de reservas (hilo 3, src/editorial/bank.ts). */
export interface AdminBank {
  bank(): Promise<unknown>;
  setBank(entryIds: string[], command: Command, expectedVersion: number): Promise<Outcome<unknown>>;
}

/** Pedido de extraordinaria tal como lo recibe el caso de uso (`ExtraRequest` del dominio). */
export interface ExtraRequestInput {
  date: IsoDate;
  publishAt: string;
  workId: string;
  recordingId?: string;
  notes: { es: string; en: string };
  ephemerisId?: string;
  guideVersion?: string;
  promptVersion?: string;
  exception?: EditorialException;
  accept?: string[];
}

/** Lo mínimo que la API necesita de una extraordinaria guardada para la vista protegida. */
export interface StoredExtra {
  date: string;
  publishAt: string;
}

/**
 * Extraordinarias (src/editorial): el caso de uso `requestExtra` y su lector. Es la única
 * entrada para crearlas; la API solo traduce HTTP y valida.
 */
export interface AdminExtras {
  request(input: ExtraRequestInput, command: Command): Promise<Outcome<unknown>>;
  list(range?: { from: IsoDate; to: IsoDate }): Promise<StoredExtra[]>;
  get(date: IsoDate, id: string): Promise<StoredExtra | null>;
}

/** Avisos (src/editorial/alerts.ts): solo lectura desde la API. */
export type AdminAlerts = Pick<AlertService, 'list'>;

export interface AdminDependencies {
  service: EditorialService;
  catalog?: Pick<CatalogRepository, 'getWork' | 'listWorks'>;
  /** Cierre semanal (hilo 2): sin lector, las publicaciones de X salen con `unknown`. */
  protection?: ProtectionReader;
  bank?: AdminBank;
  alerts?: AdminAlerts;
  /**
   * Consulta acotada a MusicBrainz, ListenBrainz y Wikidata. Sin ella el alta y el
   * enriquecimiento del catálogo no están disponibles.
   */
  resolve?: Resolver;
  extras?: AdminExtras;
  /** Efemérides y reservas de fecha (sesión 08). */
  ephemerides?: AdminEphemerides;
  /** Reloj para informar si una extraordinaria ya está publicada. */
  now?: () => Date;
}

type AdminRoute = Route<APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2>;
type Handler = (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>;

/** Un rango del calendario cubre a lo sumo dos meses (lecturas acotadas). */
const MAX_CALENDAR_DAYS = 62;
/** Un listado de extraordinarias cubre a lo sumo un año. */
const MAX_EXTRA_DAYS = 366;
const MAX_HISTORY = 500;
const DEFAULT_HISTORY = 100;
const ENTRY_FIELDS = {
  recordingId: ID_FIELD,
  notes: { kind: 'notes' },
  rationale: { kind: 'string', max: 500 },
  dateBound: { kind: 'string', max: 10 },
} as const;

const CORRECTABLE = [
  'title',
  'album',
  'year',
  'genre',
  'work-mbid',
] as const satisfies readonly CorrectableField[];
const TEXT = { kind: 'string', max: 300 } as const;
const MBID = {
  kind: 'string',
  max: 36,
  pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
} as const;

const data = adminData;
const outcome = adminOutcome;

export function createAdminRoutes({
  service,
  catalog,
  protection,
  bank,
  alerts,
  resolve,
  extras,
  ephemerides,
  now = () => new Date(),
}: AdminDependencies): AdminRoute[] {
  /** `published`: si ya pasó su instante de publicación (la API pública la muestra). */
  const withPublication = (extra: StoredExtra) => ({
    ...extra,
    published: instantOf(extra.publishAt) <= now().getTime(),
  });

  const handlers: Record<string, Handler> = {
    ...ephemerisHandlers(ephemerides),
    'GET /works': async (event) => {
      const query = readQuery(event, ['q', 'status', 'artistId']);
      const status = queryChoice(query, 'status', ['unverified', 'verified', 'review'] as const);
      const artistId = queryId(query, 'artistId');
      const text = query.q?.trim().toLowerCase();
      if (text && text.length > 100) throw invalidQuery('q', 'must not exceed 100 characters');
      if (!catalog) throw notImplemented('The catalog');
      const works = await catalog.listWorks();
      return data(
        event,
        works.filter(
          (work) =>
            (!status || work.verification === status) &&
            (!artistId || work.artistIds.includes(artistId)) &&
            (!text ||
              [work.title.value, work.credit.value].some((field) =>
                field.toLowerCase().includes(text),
              )),
        ),
      );
    },
    'GET /works/{id}': async (event) => {
      readQuery(event, []);
      if (!catalog) throw notImplemented('The catalog');
      const work = await catalog.getWork(pathId(event));
      if (!work) throw new AdminError('NOT_FOUND', 404, 'Work not found');
      const links = await Promise.all(
        work.recordings.map(async (recording) => ({
          recordingId: recording.id,
          version: await service.linkVersion(recording.id),
        })),
      );
      return data(event, { ...work, links });
    },
    'POST /works': async (event) => {
      const { title, artist, album, year, recordingMbid, reference, ...command } = readBody(event, {
        ...DECISION_FIELDS,
        title: { ...TEXT, required: true },
        artist: { ...TEXT, required: true },
        album: TEXT,
        year: { kind: 'integer', min: 1000, max: 2999 },
        recordingMbid: MBID,
        reference: { kind: 'string', max: 500 },
      });
      if (!resolve) throw notImplemented('Catalog providers');
      const result = await service.createWork(
        {
          title,
          artist,
          editorial: {
            ...(album !== undefined && { album }),
            ...(year !== undefined && { year }),
            ...(recordingMbid !== undefined && { recordingMbid }),
            ...(reference !== undefined && {
              reference,
              albumReference: reference,
              yearReference: reference,
            }),
          },
        },
        commandOf(event, command),
        resolve,
      );
      // 202: la obra existe pero alguna fuente no respondió y falta enriquecerla.
      const status = result.dryRun ? 200 : result.data.failures.length > 0 ? 202 : 201;
      return { ...outcome(event, result), statusCode: status };
    },
    'PATCH /works/{id}': async (event) => {
      const { expectedVersion, field, value, source, ...command } = readBody(event, {
        ...DECISION_FIELDS,
        expectedVersion: VERSION_FIELD,
        field: { kind: 'string', max: 20, required: true },
        value: { ...TEXT, required: true },
        source: { kind: 'string', max: 500, required: true },
      });
      if (!(CORRECTABLE as readonly string[]).includes(field)) {
        throw invalidBody(`field must be one of ${CORRECTABLE.join(', ')}`);
      }
      if (field === 'work-mbid' && !MBID.pattern.test(value)) {
        throw invalidBody('value must be a MusicBrainz work MBID');
      }
      return outcome(
        event,
        await service.correctWork(
          pathId(event),
          expectedVersion,
          { field: field as CorrectableField, value, source },
          commandOf(event, command),
        ),
      );
    },
    'POST /works/{id}/enrich': async (event) => {
      const { expectedVersion, ...command } = readBody(event, {
        ...DECISION_FIELDS,
        expectedVersion: VERSION_FIELD,
      });
      if (!resolve) throw notImplemented('Catalog providers');
      return outcome(
        event,
        await service.enrichWork(
          pathId(event),
          expectedVersion,
          commandOf(event, command),
          resolve,
        ),
      );
    },
    // Identificación propia de la grabación (política de cero persistencia de Spotify): la ruta
    // conserva su nombre, pero nunca recibe IDs, URI ni URL de Spotify.
    'PUT /works/{id}/spotify': async (event) => {
      if (containsLegacyReference(readJsonBody(event))) throw invalidBody(SPOTIFY_POLICY_MESSAGE);
      const {
        expectedVersion,
        expectedLinkVersion,
        recordingId,
        identification,
        tolerate,
        override,
        ...command
      } = readBody(event, {
        ...DECISION_FIELDS,
        expectedVersion: VERSION_FIELD,
        expectedLinkVersion: VERSION_FIELD,
        recordingId: { ...ID_FIELD, required: true },
        identification: { kind: 'string', max: 20, required: true },
        tolerate: { kind: 'ids', maxItems: TOLERABLE_REASONS.length },
        override: { kind: 'boolean' },
      });
      if (identification !== 'verified' && identification !== 'accepted')
        throw invalidBody('identification must be verified or accepted');
      for (const reason of tolerate ?? []) {
        if (!isToleratedReason(reason))
          throw invalidBody(`tolerate accepts only ${TOLERABLE_REASONS.join(', ')}`);
      }
      if (identification === 'verified' && (tolerate?.length ?? 0) > 0)
        throw invalidBody('identification verified does not accept tolerate');
      if (identification === 'accepted' && (tolerate?.length ?? 0) === 0)
        throw invalidBody('identification accepted requires at least one tolerate reason');
      return outcome(
        event,
        await service.link(
          recordingId,
          { identification, ...(tolerate && { tolerate }) },
          commandOf(event, command),
          {
            work: { id: pathId(event), expectedVersion, expectedLinkVersion },
            ...(override !== undefined && { override }),
          },
        ),
      );
    },
    'GET /entries': async (event) => {
      const query = readQuery(event, ['state']);
      const state = queryChoice(query, 'state', [
        'candidate',
        'review',
        'approved',
        'rejected',
        'scheduled',
      ] as const);
      const entries = await service.entries();
      return data(
        event,
        state === undefined
          ? entries
          : entries.filter((item) =>
              state === 'scheduled' ? item.entry.date !== undefined : item.entry.state === state,
            ),
      );
    },
    'GET /entries/{id}': async (event) => {
      readQuery(event, []);
      return data(event, await service.show(pathId(event)));
    },
    'POST /entries': async (event) => {
      const { workId, recordingId, notes, rationale, dateBound, ...command } = readBody(event, {
        ...COMMAND_FIELDS,
        ...ENTRY_FIELDS,
        workId: { ...ID_FIELD, required: true },
      });
      return outcome(
        event,
        await service.propose(
          {
            workId,
            ...(recordingId !== undefined && { recordingId }),
            ...(notes !== undefined && { notes }),
            ...(rationale !== undefined && { rationale }),
            ...(dateBound !== undefined && { dateBound }),
          },
          commandOf(event, command),
        ),
      );
    },
    'PATCH /entries/{id}': async (event) => {
      const { recordingId, notes, rationale, dateBound, approve, expectedRevision, ...command } =
        readBody(event, {
          ...DECISION_FIELDS,
          ...ENTRY_FIELDS,
          approve: { kind: 'boolean' },
          expectedRevision: VERSION_FIELD,
        });
      return outcome(
        event,
        await service.revise(
          pathId(event),
          {
            expectedRevision,
            ...(recordingId !== undefined && { recordingId }),
            ...(notes !== undefined && { notes }),
            ...(rationale !== undefined && { rationale }),
            ...(dateBound !== undefined && { dateBound }),
            ...(approve !== undefined && { approve }),
          },
          commandOf(event, command),
        ),
      );
    },
    'POST /entries/{id}/approve': async (event) => {
      const body = readBody(event, {
        ...DECISION_FIELDS,
        expectedRevision: VERSION_FIELD,
        accept: { kind: 'ids', maxItems: 20 },
      });
      return outcome(
        event,
        await service.approve(
          pathId(event),
          {
            expectedRevision: body.expectedRevision,
            ...(body.accept !== undefined && { accept: body.accept }),
          },
          commandOf(event, body),
        ),
      );
    },
    'POST /entries/{id}/reject': async (event) => {
      const body = readBody(event, {
        ...DECISION_FIELDS,
        expectedRevision: VERSION_FIELD,
      });
      return outcome(
        event,
        await service.reject(pathId(event), commandOf(event, body), body.expectedRevision),
      );
    },
    'PUT /entries/{id}/x-note': async (event) => {
      const id = pathId(event);
      if (!id.startsWith('ent_')) throw invalidPath('id', 'must identify an entry');
      const body = readBody(event, {
        ...DECISION_FIELDS,
        text: { kind: 'string', max: 1000 },
        approve: { kind: 'boolean' },
        expectedXRevision: VERSION_FIELD,
      });
      return outcome(
        event,
        await service.setXNote(
          id,
          {
            ...(body.text !== undefined && { text: body.text }),
            ...(body.approve !== undefined && { approve: body.approve }),
            expectedXRevision: body.expectedXRevision,
          },
          commandOf(event, body),
        ),
      );
    },
    'GET /calendar': async (event) => {
      const query = readQuery(event, ['from', 'to']);
      const from = queryDate(query, 'from') ?? missing('from');
      const to = queryDate(query, 'to') ?? missing('to');
      if (from > to) throw invalidQuery('to', 'must not be before from');
      if (addDays(from, MAX_CALENDAR_DAYS - 1) < to) {
        throw invalidQuery('to', `the range allows at most ${MAX_CALENDAR_DAYS} days`);
      }
      return data(event, await service.calendar(from, to));
    },
    'PUT /days/{date}': async (event) => {
      const body = readBody(event, {
        ...DECISION_FIELDS,
        expectedVersion: VERSION_FIELD,
        entryId: { ...ID_FIELD, required: true },
        replace: { kind: 'boolean' },
        override: { kind: 'boolean' },
        accept: { kind: 'ids', maxItems: 20 },
        exception: { kind: 'exception' },
        ephemerisId: EPHEMERIS_ID_FIELD,
        expectedEntryId: { kind: 'nullableId' },
        expectedSource: { kind: 'source' },
      });
      return outcome(
        event,
        await service.assign(
          pathDate(event),
          body.entryId,
          {
            expectedVersion: body.expectedVersion,
            ...(body.expectedSource !== undefined && { expectedSource: body.expectedSource }),
            ...(body.replace !== undefined && { replace: body.replace }),
            ...(body.override !== undefined && { override: body.override }),
            ...(body.accept !== undefined && { accept: body.accept }),
            ...(body.exception !== undefined && { exception: body.exception }),
            ...(body.ephemerisId !== undefined && { ephemerisId: body.ephemerisId }),
            ...(body.expectedEntryId !== undefined && { expectedEntryId: body.expectedEntryId }),
          },
          commandOf(event, body),
        ),
      );
    },
    'POST /days/{date}/postpone': async (event) => {
      const body = readBody(event, {
        ...DECISION_FIELDS,
        expectedVersion: VERSION_FIELD,
        override: { kind: 'boolean' },
        expectedEntryId: ID_FIELD,
      });
      return outcome(
        event,
        await service.postpone(
          pathDate(event),
          {
            expectedVersion: body.expectedVersion,
            ...(body.override !== undefined && { override: body.override }),
            ...(body.expectedEntryId !== undefined && { expectedEntryId: body.expectedEntryId }),
          },
          commandOf(event, body),
        ),
      );
    },
    'PUT /days/{date}/pin': (event) => pin(event, true),
    'DELETE /days/{date}/pin': (event) => pin(event, false),
    'GET /days/{date}/decision': async (event) => {
      readQuery(event, []);
      return data(event, await service.why(pathDate(event)));
    },
    'GET /vetoes': async (event) => {
      const query = readQuery(event, ['status']);
      const status =
        queryChoice(query, 'status', ['active', 'revoked', 'all'] as const) ?? 'active';
      const vetoes: Veto[] = await service.vetoes();
      return data(
        event,
        status === 'all' ? vetoes : vetoes.filter((v) => v.active === (status === 'active')),
      );
    },
    'PUT /vetoes/{scope}/{id}': (event) => veto(event, true),
    'DELETE /vetoes/{scope}/{id}': (event) => veto(event, false),
    'GET /bank': async (event) => {
      readQuery(event, []);
      if (!bank) throw notImplemented('The reserve bank');
      return data(event, await bank.bank());
    },
    'PUT /bank': async (event) => {
      const body = readBody(event, {
        ...DECISION_FIELDS,
        entryIds: { kind: 'ids', maxItems: BANK_SIZE, required: true },
        expectedVersion: VERSION_FIELD,
      });
      if (!bank) throw notImplemented('The reserve bank');
      return outcome(
        event,
        await bank.setBank(body.entryIds, commandOf(event, body), body.expectedVersion),
      );
    },
    'GET /alerts': async (event) => {
      const query = readQuery(event, ['level', 'status']);
      const level = queryChoice(query, 'level', ALERT_LEVELS);
      const status = queryChoice(query, 'status', ['open', 'resolved', 'all'] as const);
      if (!alerts) throw notImplemented('Alerts');
      return data(
        event,
        await alerts.list({
          ...(level !== undefined && { level }),
          ...(status !== undefined && { status }),
        }),
      );
    },
    'GET /history': async (event) => {
      const query = readQuery(event, ['date', 'workId', 'entryId', 'year', 'limit']);
      const date = queryDate(query, 'date');
      const workId = queryId(query, 'workId');
      const entryId = queryId(query, 'entryId');
      const year = queryInteger(query, 'year', 1000, 9999);
      const limit = queryInteger(query, 'limit', 1, MAX_HISTORY) ?? DEFAULT_HISTORY;
      const events = await service.history({
        ...(year !== undefined && { year }),
        ...(date !== undefined && { date }),
        ...(workId !== undefined && { workId }),
        ...(entryId !== undefined && { entryId }),
      });
      // Los más recientes; `total` dice cuántos hay con ese filtro.
      return data(event, events.slice(-limit), { total: events.length });
    },
    'GET /x/next': async (event) => {
      const query = readQuery(event, ['from', 'count']);
      const from = queryDate(query, 'from');
      const count = queryInteger(query, 'count', 1, 60);
      const [result, view] = await Promise.all([
        service.xNext({
          ...(from !== undefined && { from }),
          ...(count !== undefined && { count }),
        }),
        protection?.(),
      ]);
      return data(event, withProtection(result, view));
    },
    'GET /editions/{key}/x': async (event) => {
      readQuery(event, []);
      const date = pathDate(event, 'key');
      const [post, view] = await Promise.all([service.xPost(date), protection?.()]);
      return data(event, {
        ...post,
        protection: view ? view.of(date) : 'unknown',
        protectedThrough: view?.protectedThrough ?? null,
      });
    },
    'POST /extras': async (event) => {
      const {
        date,
        publishAt,
        workId,
        recordingId,
        notes,
        ephemerisId,
        guideVersion,
        promptVersion,
        exception,
        accept,
        ...body
      } = readBody(event, {
        ...DECISION_FIELDS,
        date: { kind: 'string', max: 10, required: true },
        publishAt: { kind: 'string', max: 30, pattern: UTC_INSTANT, required: true },
        workId: { ...ID_FIELD, required: true },
        recordingId: ID_FIELD,
        notes: { kind: 'notes', required: true },
        ephemerisId: ID_FIELD,
        guideVersion: ID_FIELD,
        promptVersion: ID_FIELD,
        exception: { kind: 'exception' },
        accept: { kind: 'ids', maxItems: 20 },
      });
      if (!isIsoDate(date)) throw invalidBody('date must be a date in YYYY-MM-DD format');
      if (Number.isNaN(instantOf(publishAt))) {
        throw invalidBody('publishAt must be a valid UTC instant (ISO 8601 ending in Z)');
      }
      // Las notas ES y EN son obligatorias en una extraordinaria (sin ellas no se aprueba).
      if (notes.es === undefined || notes.en === undefined) {
        throw invalidBody('notes.es and notes.en are required');
      }
      if (!extras) throw notImplemented('Extra editions');
      const result = await extras.request(
        {
          date,
          publishAt,
          workId,
          ...(recordingId !== undefined && { recordingId }),
          notes: { es: notes.es, en: notes.en },
          ...(ephemerisId !== undefined && { ephemerisId }),
          ...(guideVersion !== undefined && { guideVersion }),
          ...(promptVersion !== undefined && { promptVersion }),
          ...(exception !== undefined && { exception }),
          ...(accept !== undefined && { accept }),
        },
        commandOf(event, body),
      );
      return { ...outcome(event, result), statusCode: result.dryRun ? 200 : 201 };
    },
    'GET /extras': async (event) => {
      const query = readQuery(event, ['year', 'from', 'to']);
      const year = queryInteger(query, 'year', 1000, 9999);
      const from = queryDate(query, 'from');
      const to = queryDate(query, 'to');
      let range: { from: IsoDate; to: IsoDate } | undefined;
      if (year !== undefined) {
        if (from !== undefined || to !== undefined) {
          throw invalidQuery('year', 'cannot be combined with from and to');
        }
        range = { from: `${year}-01-01`, to: `${year}-12-31` };
      } else if (from !== undefined || to !== undefined) {
        if (from === undefined) missing('from');
        if (to === undefined) missing('to');
        if (from > to) throw invalidQuery('to', 'must not be before from');
        if (addDays(from, MAX_EXTRA_DAYS - 1) < to) {
          throw invalidQuery('to', `the range allows at most ${MAX_EXTRA_DAYS} days`);
        }
        range = { from, to };
      }
      if (!extras) throw notImplemented('Extra editions');
      return data(event, (await extras.list(range)).map(withPublication));
    },
    'GET /extras/{date}/{id}': async (event) => {
      readQuery(event, []);
      const date = pathDate(event);
      const id = event.pathParameters?.id;
      if (id === undefined || !EXTRA_ID.test(id)) throw invalidPath('id', 'has an invalid format');
      if (!extras) throw notImplemented('Extra editions');
      const extra = await extras.get(date, id);
      if (!extra) throw new AdminError('NOT_FOUND', 404, 'Extra edition not found');
      return data(event, withPublication(extra));
    },
  };

  async function pin(event: APIGatewayProxyEventV2, pinned: boolean) {
    const body = readBody(event, {
      ...DECISION_FIELDS,
      expectedVersion: VERSION_FIELD,
      expectedEntryId: ID_FIELD,
    });
    return outcome(
      event,
      await service.setPinned(pathDate(event), pinned, commandOf(event, body), {
        expectedVersion: body.expectedVersion,
        ...(body.expectedEntryId !== undefined && { expectedEntryId: body.expectedEntryId }),
      }),
    );
  }

  async function veto(event: APIGatewayProxyEventV2, active: boolean) {
    const body = readBody(event, DECISION_FIELDS);
    const scope = pathChoice(event, 'scope', ['work', 'artist'] as const);
    return outcome(
      event,
      await service.setVeto(scope, pathId(event), active, commandOf(event, body)),
    );
  }

  return ADMIN_ROUTES.map(([method, path]: readonly [AdminMethod, string]) => {
    const handler = handlers[`${method} ${path}`];
    if (!handler) throw new Error(`Admin route without handler: ${method} ${path}`);
    return { method, path: adminPath(path), handler };
  });
}

function missing(name: string): never {
  throw invalidQuery(name, 'is required');
}

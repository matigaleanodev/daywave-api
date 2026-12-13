import type { Route } from '@middy/http-router';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ALERT_LEVELS, type AlertService } from '../editorial/alerts.ts';
import { BANK_SIZE } from '../editorial/bank.ts';
import type { Command, EditorialService, Outcome } from '../editorial/service.ts';
import type { Veto } from '../editorial/types.ts';
import { addDays } from '../shared/dates.ts';
import { invalidQuery, notImplemented } from './errors.ts';
import { adminResponse } from './http.ts';
import { ADMIN_ROUTES, adminPath, type AdminMethod } from './route-table.ts';
import {
  COMMAND_FIELDS,
  commandOf,
  ID_FIELD,
  pathChoice,
  pathDate,
  pathId,
  queryChoice,
  queryDate,
  queryId,
  queryInteger,
  readBody,
  readQuery,
} from './validation.ts';
import { withProtection, type ProtectionReader } from '../editorial/x-schedule.ts';

/** Banco de reservas (hilo 3, src/editorial/bank.ts). */
export interface AdminBank {
  bank(): Promise<unknown>;
  setBank(entryIds: string[], command: Command): Promise<Outcome<unknown>>;
}

/** Avisos (src/editorial/alerts.ts): solo lectura desde la API. */
export type AdminAlerts = Pick<AlertService, 'list'>;

export interface AdminDependencies {
  service: EditorialService;
  /** Cierre semanal (hilo 2): sin lector, las publicaciones de X salen con `unknown`. */
  protection?: ProtectionReader;
  bank?: AdminBank;
  alerts?: AdminAlerts;
}

type AdminRoute = Route<APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2>;
type Handler = (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>;

/** Un rango del calendario cubre a lo sumo dos meses (lecturas acotadas). */
const MAX_CALENDAR_DAYS = 62;
const MAX_HISTORY = 500;
const DEFAULT_HISTORY = 100;

const ok = (event: APIGatewayProxyEventV2, body: unknown) =>
  adminResponse(200, body, event.requestContext?.requestId);
const data = (event: APIGatewayProxyEventV2, value: unknown) => ok(event, { data: value });

export function createAdminRoutes({
  service,
  protection,
  bank,
  alerts,
}: AdminDependencies): AdminRoute[] {
  const handlers: Record<string, Handler> = {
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
    'POST /entries/{id}/approve': async (event) => {
      const body = readBody(event, {
        ...COMMAND_FIELDS,
        expectedRevision: { kind: 'integer', min: 0, max: 1_000_000 },
        accept: { kind: 'ids', maxItems: 20 },
      });
      return ok(
        event,
        await service.approve(
          pathId(event),
          {
            ...(body.expectedRevision !== undefined && { expectedRevision: body.expectedRevision }),
            ...(body.accept !== undefined && { accept: body.accept }),
          },
          commandOf(body),
        ),
      );
    },
    'POST /entries/{id}/reject': async (event) => {
      const body = readBody(event, {
        ...COMMAND_FIELDS,
        reason: { ...COMMAND_FIELDS.reason, required: true },
      });
      return ok(event, await service.reject(pathId(event), commandOf(body)));
    },
    'PUT /entries/{id}/x-note': async (event) => {
      const body = readBody(event, {
        ...COMMAND_FIELDS,
        text: { kind: 'string', max: 1000 },
        approve: { kind: 'boolean' },
        expectedXRevision: { kind: 'integer', min: 0, max: 1_000_000 },
      });
      return ok(
        event,
        await service.setXNote(
          pathId(event),
          {
            ...(body.text !== undefined && { text: body.text }),
            ...(body.approve !== undefined && { approve: body.approve }),
            ...(body.expectedXRevision !== undefined && {
              expectedXRevision: body.expectedXRevision,
            }),
          },
          commandOf(body),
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
        ...COMMAND_FIELDS,
        entryId: { ...ID_FIELD, required: true },
        replace: { kind: 'boolean' },
        override: { kind: 'boolean' },
        accept: { kind: 'ids', maxItems: 20 },
        exception: { kind: 'exception' },
        expectedEntryId: { kind: 'nullableId' },
      });
      return ok(
        event,
        await service.assign(
          pathDate(event),
          body.entryId,
          {
            ...(body.replace !== undefined && { replace: body.replace }),
            ...(body.override !== undefined && { override: body.override }),
            ...(body.accept !== undefined && { accept: body.accept }),
            ...(body.exception !== undefined && { exception: body.exception }),
            ...(body.expectedEntryId !== undefined && { expectedEntryId: body.expectedEntryId }),
          },
          commandOf(body),
        ),
      );
    },
    'POST /days/{date}/postpone': async (event) => {
      const body = readBody(event, {
        ...COMMAND_FIELDS,
        override: { kind: 'boolean' },
        expectedEntryId: ID_FIELD,
      });
      return ok(
        event,
        await service.postpone(
          pathDate(event),
          {
            ...(body.override !== undefined && { override: body.override }),
            ...(body.expectedEntryId !== undefined && { expectedEntryId: body.expectedEntryId }),
          },
          commandOf(body),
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
        ...COMMAND_FIELDS,
        entryIds: { kind: 'ids', maxItems: BANK_SIZE, required: true },
      });
      if (!bank) throw notImplemented('The reserve bank');
      return ok(event, await bank.setBank(body.entryIds, commandOf(body)));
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
      const query = readQuery(event, ['date', 'workId', 'entryId', 'limit']);
      const date = queryDate(query, 'date');
      const workId = queryId(query, 'workId');
      const entryId = queryId(query, 'entryId');
      const limit = queryInteger(query, 'limit', 1, MAX_HISTORY) ?? DEFAULT_HISTORY;
      const events = await service.history({
        ...(date !== undefined && { date }),
        ...(workId !== undefined && { workId }),
        ...(entryId !== undefined && { entryId }),
      });
      // Los más recientes; `total` dice cuántos hay con ese filtro.
      return ok(event, { data: events.slice(-limit), total: events.length });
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
  };

  async function pin(event: APIGatewayProxyEventV2, pinned: boolean) {
    const body = readBody(event, { ...COMMAND_FIELDS, expectedEntryId: ID_FIELD });
    return ok(
      event,
      await service.setPinned(
        pathDate(event),
        pinned,
        commandOf(body),
        body.expectedEntryId !== undefined ? { expectedEntryId: body.expectedEntryId } : {},
      ),
    );
  }

  async function veto(event: APIGatewayProxyEventV2, active: boolean) {
    const body = readBody(event, {
      ...COMMAND_FIELDS,
      reason: { ...COMMAND_FIELDS.reason, required: true },
    });
    const scope = pathChoice(event, 'scope', ['work', 'artist'] as const);
    return ok(event, await service.setVeto(scope, pathId(event), active, commandOf(body)));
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

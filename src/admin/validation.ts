import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import type { Command } from '../editorial/service.ts';
import type { EditorialException, Notes } from '../editorial/types.ts';
import { EPHEMERIS_ID_PATTERN } from '../ephemeris/model.ts';
import { isIsoDate, type IsoDate } from '../shared/dates.ts';
import { AdminError, forbidden, invalidBody, invalidPath, invalidQuery } from './errors.ts';

/** Una orden es un objeto JSON chico: nada justifica cuerpos grandes en esta API. */
export const MAX_BODY_BYTES = 16 * 1024;
/** Identificadores del dominio (ent_, wrk_, art_, …) y de idempotencia. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
/** Subconjunto del formato del dominio (`REQUEST_ID_PATTERN`): lo que pasa acá, pasa allá. */
export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,99}$/;

type Spec =
  | { kind: 'string'; max: number; pattern?: RegExp; required?: boolean }
  | { kind: 'boolean'; required?: boolean }
  | { kind: 'integer'; min: number; max: number; required?: boolean }
  | { kind: 'ids'; maxItems: number; required?: boolean }
  | { kind: 'exception'; required?: boolean }
  | { kind: 'notes'; required?: boolean }
  | { kind: 'source'; required?: boolean }
  | { kind: 'nullableId'; required?: boolean }
  | { kind: 'object'; fields: Record<string, Spec>; required?: boolean }
  | {
      kind: 'objects';
      fields: Record<string, Spec>;
      minItems: number;
      maxItems: number;
      /** Campo que no puede repetirse entre elementos. */
      unique?: string;
      required?: boolean;
    };

type ValueOf<S extends Spec> = S extends { kind: 'string' }
  ? string
  : S extends { kind: 'boolean' }
    ? boolean
    : S extends { kind: 'integer' }
      ? number
      : S extends { kind: 'ids' }
        ? string[]
        : S extends { kind: 'exception' }
          ? EditorialException
          : S extends { kind: 'nullableId' }
            ? string | null
            : S extends { kind: 'notes' }
              ? Notes
              : S extends { kind: 'source' }
                ? { date: IsoDate; version: number }
                : S extends { kind: 'objects'; fields: infer F extends Record<string, Spec> }
                  ? Parsed<F>[]
                  : S extends { kind: 'object'; fields: infer F extends Record<string, Spec> }
                    ? Parsed<F>
                    : never;

export type Parsed<T extends Record<string, Spec>> = {
  [K in keyof T]: T[K] extends { required: true } ? ValueOf<T[K]> : ValueOf<T[K]> | undefined;
};

/** Campos comunes de toda escritura. `requestId` es obligatorio: hace idempotente la orden. */
export const COMMAND_FIELDS = {
  requestId: { kind: 'string', max: 100, pattern: REQUEST_ID, required: true },
  reason: { kind: 'string', max: 500 },
  dryRun: { kind: 'boolean' },
} as const satisfies Record<string, Spec>;

export const DECISION_FIELDS = {
  ...COMMAND_FIELDS,
  reason: { ...COMMAND_FIELDS.reason, required: true },
} as const satisfies Record<string, Spec>;
export const VERSION_FIELD = {
  kind: 'integer',
  min: 0,
  max: Number.MAX_SAFE_INTEGER,
  required: true,
} as const satisfies Spec;

export const ID_FIELD = { kind: 'string', max: 100, pattern: ID } as const satisfies Spec;
/** Identidad de una efeméride (`eph_…`): segura en una ruta, sin `#` ni `/`. */
export const EPHEMERIS_ID_FIELD = {
  kind: 'string',
  max: 20,
  pattern: EPHEMERIS_ID_PATTERN,
} as const satisfies Spec;
/** E-1 y E-2 se contrastan con un registro de efemérides: una etiqueta sola no alcanza. */
const EXCEPTIONS_WITH_EPHEMERIS = new Set(['E-1', 'E-2']);

const EXCEPTION_KINDS = new Set(['E-1', 'E-2', 'E-3']);

function check(name: string, spec: Spec, value: unknown): unknown {
  switch (spec.kind) {
    case 'string': {
      if (typeof value !== 'string') throw invalidBody(`${name} must be a string`);
      if (value.trim() === '') throw invalidBody(`${name} must not be empty`);
      if (value.length > spec.max) throw invalidBody(`${name} exceeds ${spec.max} characters`);
      if (spec.pattern && !spec.pattern.test(value))
        throw invalidBody(`${name} has an invalid format`);
      return value;
    }
    case 'boolean':
      if (typeof value !== 'boolean') throw invalidBody(`${name} must be a boolean`);
      return value;
    case 'integer':
      if (
        !Number.isInteger(value) ||
        (value as number) < spec.min ||
        (value as number) > spec.max
      ) {
        throw invalidBody(`${name} must be an integer between ${spec.min} and ${spec.max}`);
      }
      return value;
    case 'ids': {
      if (!Array.isArray(value)) throw invalidBody(`${name} must be an array`);
      if (value.length > spec.maxItems) throw invalidBody(`${name} allows ${spec.maxItems} items`);
      for (const item of value) check(`${name}[]`, ID_FIELD, item);
      if (new Set(value).size !== value.length) throw invalidBody(`${name} has duplicates`);
      return value;
    }
    case 'nullableId':
      return value === null ? null : check(name, ID_FIELD, value);
    case 'source': {
      const source = readObject(name, value, {
        date: { kind: 'string', max: 10, required: true },
        version: VERSION_FIELD,
      });
      if (!isIsoDate(source.date))
        throw invalidBody(`${name}.date must be a date in YYYY-MM-DD format`);
      return source;
    }
    case 'notes':
      return readObject(name, value, {
        es: { kind: 'string', max: 2000 },
        en: { kind: 'string', max: 2000 },
      });
    case 'exception': {
      const fields = readObject(name, value, {
        kind: { kind: 'string', max: 3, required: true },
        reason: { kind: 'string', max: 500, required: true },
        evidence: { kind: 'string', max: 500 },
        ephemerisId: EPHEMERIS_ID_FIELD,
      });
      if (!EXCEPTION_KINDS.has(fields.kind))
        throw invalidBody(`${name}.kind must be E-1, E-2 or E-3`);
      if (EXCEPTIONS_WITH_EPHEMERIS.has(fields.kind) && fields.ephemerisId === undefined) {
        throw invalidBody(`${name}.ephemerisId is required for ${fields.kind}`);
      }
      return fields;
    }
    case 'object':
      return readObject(name, value, spec.fields);
    case 'objects': {
      if (!Array.isArray(value)) throw invalidBody(`${name} must be an array`);
      if (value.length < spec.minItems || value.length > spec.maxItems) {
        throw invalidBody(`${name} must have between ${spec.minItems} and ${spec.maxItems} items`);
      }
      const items = value.map((item) => readObject(`${name}[]`, item, spec.fields));
      if (spec.unique !== undefined) {
        const keys = items.map((item) => item[spec.unique!]);
        if (new Set(keys).size !== keys.length) throw invalidBody(`${name} has duplicates`);
      }
      return items;
    }
  }
}

function readObject<const T extends Record<string, Spec>>(
  name: string,
  value: unknown,
  specs: T,
): Parsed<T> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidBody(`${name} must be a JSON object`);
  }
  const source = value as Record<string, unknown>;
  const unknown = Object.keys(source).filter((key) => !Object.hasOwn(specs, key));
  if (unknown.length > 0) throw invalidBody(`Unknown fields: ${unknown.sort().join(', ')}`);
  const result: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(specs)) {
    const field = name === 'body' ? key : `${name}.${key}`;
    if (source[key] === undefined) {
      if (spec.required) throw invalidBody(`${field} is required`);
      continue;
    }
    result[key] = check(field, spec, source[key]);
  }
  return result as Parsed<T>;
}

/** Cuerpo JSON estricto: tipo de contenido, tamaño, objeto plano y sin campos desconocidos. */
export function readJsonBody(event: APIGatewayProxyEventV2): unknown {
  const type = event.headers?.['content-type'] ?? '';
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    throw new AdminError('UNSUPPORTED_MEDIA_TYPE', 415, 'content-type must be application/json');
  }
  const raw = event.body ?? '';
  const bytes = event.isBase64Encoded ? Buffer.from(raw, 'base64') : Buffer.from(raw, 'utf8');
  if (bytes.length > MAX_BODY_BYTES) {
    throw new AdminError('PAYLOAD_TOO_LARGE', 413, `body exceeds ${MAX_BODY_BYTES} bytes`);
  }
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    throw invalidBody('body must be valid JSON');
  }
}

export function readBody<const T extends Record<string, Spec>>(
  event: APIGatewayProxyEventV2,
  specs: T,
): Parsed<T> {
  return readObject('body', readJsonBody(event), specs);
}

/** Solo los parámetros de consulta conocidos; cualquier otro es un error, no se ignora. */
export function readQuery(
  event: APIGatewayProxyEventV2,
  allowed: readonly string[],
): Record<string, string | undefined> {
  const query = event.queryStringParameters ?? {};
  const unknown = Object.keys(query).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw invalidQuery(unknown.sort().join(', '), 'unknown parameter');
  return query;
}

export function queryDate(query: Record<string, string | undefined>, name: string) {
  const value = query[name];
  if (value === undefined) return undefined;
  if (!isIsoDate(value)) throw invalidQuery(name, 'must be a date in YYYY-MM-DD format');
  return value;
}

export function queryInteger(
  query: Record<string, string | undefined>,
  name: string,
  min: number,
  max: number,
) {
  const value = query[name];
  if (value === undefined) return undefined;
  if (!/^\d{1,4}$/.test(value) || Number(value) < min || Number(value) > max) {
    throw invalidQuery(name, `must be an integer between ${min} and ${max}`);
  }
  return Number(value);
}

export function queryId(query: Record<string, string | undefined>, name: string) {
  const value = query[name];
  if (value === undefined) return undefined;
  if (!ID.test(value)) throw invalidQuery(name, 'has an invalid format');
  return value;
}

export function queryChoice<const T extends string>(
  query: Record<string, string | undefined>,
  name: string,
  choices: readonly T[],
): T | undefined {
  const value = query[name];
  if (value === undefined) return undefined;
  if (!(choices as readonly string[]).includes(value)) {
    throw invalidQuery(name, `must be one of ${choices.join(', ')}`);
  }
  return value as T;
}

export function pathDate(event: APIGatewayProxyEventV2, name = 'date'): IsoDate {
  const value = event.pathParameters?.[name];
  if (value === undefined || !isIsoDate(value)) {
    throw invalidPath(name, 'must be a date in YYYY-MM-DD format');
  }
  return value;
}

export function pathId(event: APIGatewayProxyEventV2, name = 'id'): string {
  const value = event.pathParameters?.[name];
  if (value === undefined || !ID.test(value)) throw invalidPath(name, 'has an invalid format');
  return value;
}

export function pathChoice<const T extends string>(
  event: APIGatewayProxyEventV2,
  name: string,
  choices: readonly T[],
): T {
  const value = event.pathParameters?.[name];
  if (value === undefined || !(choices as readonly string[]).includes(value)) {
    throw invalidPath(name, `must be one of ${choices.join(', ')}`);
  }
  return value as T;
}

interface IamContext {
  accountId?: string;
  userArn?: string;
}

export const iamOf = (event: APIGatewayProxyEventV2): IamContext | undefined =>
  (event.requestContext as { authorizer?: { iam?: IamContext } } | undefined)?.authorizer?.iam;

export function commandOf(
  event: APIGatewayProxyEventV2,
  body: Parsed<typeof COMMAND_FIELDS>,
): Command {
  const principal = iamOf(event)?.userArn;
  if (!principal) throw forbidden();
  return {
    requestId: body.requestId,
    actor: 'mati',
    principal,
    ...(body.reason !== undefined && { reason: body.reason }),
    ...(body.dryRun !== undefined && { dryRun: body.dryRun }),
  };
}

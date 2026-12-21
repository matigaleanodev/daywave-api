/**
 * Limpieza de datos de Spotify ya guardados con la política anterior. Segura (escrituras
 * condicionales), idempotente (lo limpio no cambia) y verificable (`findSpotifyData` vacío en todo
 * el recorrido). Nunca devuelve ni informa valores: solo claves de ítem saneadas y rutas.
 */
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  ScanCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import {
  linkCommandOf,
  plannedFor,
  type IdentificationFile,
  type PlannedIdentification,
} from './identifications.ts';
import {
  findSpotifyData,
  isLegacyIdKey,
  OWN_PLAYLIST_PARTITION,
  REDACTION_MARK,
  safePath,
  stripSpotifyData,
} from './spotify-data.ts';

export type Item = Record<string, unknown> & { pk: string; date: string };
export interface ItemKey {
  pk: string;
  date: string;
}

/** Escritura de una corrección; `expectVersion` es la versión leída (null: el ítem no tiene). */
export type PurgeWrite =
  | { type: 'put'; item: Item; expectVersion: number | null }
  | { type: 'remove'; key: ItemKey; attributes: string[]; expectVersion: number | null }
  | { type: 'delete'; key: ItemKey };

export type ItemPlan =
  | { kind: 'clean' }
  | { kind: 'fix'; paths: string[]; write: PurgeWrite }
  /** Partición sin transformación conocida: no se toca, se informa para revisión manual. */
  | { kind: 'manual'; paths: string[] };

/** Proyecciones y estados planos: se quitan atributos de primer nivel sin reescribir el resto. */
const isFlat = (pk: string) =>
  pk === 'TRACK' || pk === 'EXTRA' || pk === OWN_PLAYLIST_PARTITION || /^PLAYLIST#\d{4}$/.test(pk);
/** Historial y órdenes: se depuran los campos de Spotify y queda la marca. */
const isRedactable = (pk: string) => pk === 'REQ' || /^EVENT#\d{4}$/.test(pk);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const versionOf = (item: Item) => (typeof item.version === 'number' ? item.version : null);
const topLevel = (path: string) => !/[.[]/.test(path);

/**
 * Enlace legado → forma propia, sin nada del proveedor. Con identificación aprobada en el archivo
 * de identificaciones, queda con esa identificación y sus tolerancias; sin ella, `verified`.
 */
function planLink(
  item: Item,
  paths: string[],
  version: number | null,
  planned: PlannedIdentification | undefined,
): ItemPlan {
  if (!isRecord(item.data) || paths.some((path) => !path.startsWith('data.'))) {
    return { kind: 'manual', paths };
  }
  const data = stripSpotifyData(item.data);
  const changed = [...paths];
  // Una disponibilidad sobre el ID quitado ya no vale: queda desconocida hasta el próximo control.
  if (isRecord(item.data.availability) && 'trackId' in item.data.availability) {
    delete data.availability;
    changed.push('data.availability');
  }
  if (planned) {
    if (data.identification !== planned.identification) changed.push('data.identification');
    const before = Array.isArray(data.tolerate) ? [...(data.tolerate as string[])].sort() : [];
    if (before.join(',') !== (planned.tolerate ?? []).join(',')) changed.push('data.tolerate');
    data.identification = planned.identification;
    if (planned.tolerate && planned.tolerate.length > 0) data.tolerate = [...planned.tolerate];
    else delete data.tolerate;
  } else if (data.identification !== 'verified' && data.identification !== 'accepted') {
    data.identification = 'verified';
    changed.push('data.identification');
  }
  return {
    kind: 'fix',
    paths: changed,
    write: {
      type: 'put',
      item: { ...item, data, ...(version !== null && { version: version + 1 }) },
      expectVersion: version,
    },
  };
}

/** Qué hacer con un ítem leído. Puro. `now` es el instante de la marca de depuración. */
export function planItem(item: Item, now: string, identifications?: IdentificationFile): ItemPlan {
  const paths = findSpotifyData(item);
  if (paths.length === 0) return { kind: 'clean' };
  const { pk, date } = item;
  const key = { pk, date };
  const version = versionOf(item);
  if (isLegacyIdKey(pk, date)) return { kind: 'fix', paths, write: { type: 'delete', key } };
  // Una clave del ítem con forma de Spotify no se puede reescribir sin conocer la partición.
  if (paths.includes('pk') || paths.includes('date')) return { kind: 'manual', paths };
  if (pk === 'LINK' && date.startsWith('spotify#')) {
    return planLink(item, paths, version, plannedFor(identifications, date));
  }
  if (isFlat(pk)) {
    if (!paths.every(topLevel)) return { kind: 'manual', paths };
    return {
      kind: 'fix',
      paths,
      write: { type: 'remove', key, attributes: paths, expectVersion: version },
    };
  }
  if (isRedactable(pk)) {
    const clean = stripSpotifyData(item);
    return {
      kind: 'fix',
      paths,
      write: {
        type: 'put',
        item: {
          ...clean,
          [REDACTION_MARK]: now,
          ...(version !== null && { version: version + 1 }),
        },
        expectVersion: version,
      },
    };
  }
  return { kind: 'manual', paths };
}

/** Clave imprimible: una clave con forma de Spotify se enmascara. */
export function safeKey(item: ItemKey): ItemKey {
  const flagged = findSpotifyData(item);
  const mask = (field: 'pk' | 'date') => {
    if (!flagged.includes(field)) return item[field];
    return field === 'date' && isLegacyIdKey(item.pk, item.date) ? 'id#<redacted>' : '<redacted>';
  };
  return { pk: mask('pk'), date: mask('date') };
}

export type PurgeMode = 'dry-run' | 'write' | 'verify';

export interface PartitionReport {
  /** Ítems con datos de Spotify al leerlos. */
  items: number;
  fix: number;
  delete: number;
  manual: number;
  /** Ruta saneada (`safePath`) → cantidad de ítems. */
  paths: Record<string, number>;
}

export interface PurgeReport {
  mode: PurgeMode;
  table: string;
  scanned: number;
  /** Ítems con datos de Spotify encontrados en el recorrido. */
  found: number;
  /** Escrituras confirmadas (solo `write`). */
  applied: number;
  partitions: Record<string, PartitionReport>;
  /** Ítems sin transformación conocida: revisión manual. */
  manual: ItemKey[];
  /** Ítems que siguieron cambiando o fallando tras los reintentos. */
  conflicts: ItemKey[];
  /**
   * Solo con archivo de identificaciones: identificación con la que queda cada `LINK` legado que
   * se limpia (claves propias, nunca valores).
   */
  links?: LinkOutcome[];
  /** Solo con archivo de identificaciones: qué pasa con cada grabación listada. */
  identifications?: ListedReport;
}

export interface LinkOutcome {
  recordingId: string;
  identification: PlannedIdentification['identification'];
  tolerate?: string[];
  /** `file`: la del archivo de identificaciones; `default`: la que deja la limpieza. */
  from: 'file' | 'default';
}

/**
 * Estado de una grabación del archivo: `purge` (la limpieza la deja así), `applied` (la dejó
 * así esta corrida), `ok` (ya la tiene), `link` (ya tiene forma propia distinta: usar `command`),
 * `missing` (no hay `LINK`), `manual` o `unresolved` (revisar a mano).
 */
export type ListedStatus =
  'purge' | 'applied' | 'ok' | 'link' | 'missing' | 'manual' | 'unresolved';

export interface ListedReport {
  apply: (PlannedIdentification & { status: ListedStatus; command?: string })[];
  /** Decisiones abiertas: no se aplican; la grabación queda como la deje la limpieza. */
  pending: IdentificationFile['pending'];
}

export interface PurgeOptions {
  mode: PurgeMode;
  now?: () => Date;
  /** Intentos por ítem ante conflicto de versión o limitación transitoria. */
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  pageSize?: number;
  /** Identificaciones aprobadas para los `LINK` legados (archivo validado). */
  identifications?: IdentificationFile;
}

const MAX_ATTEMPTS = 4;
const BACKOFF_MS = 100;
const TRANSIENT = new Set([
  'ThrottlingException',
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'InternalServerError',
  'TransactionConflictException',
]);
const errorName = (error: unknown) =>
  typeof error === 'object' && error !== null && 'name' in error ? String(error.name) : '';

/** Error sin valores: el mensaje del proveedor podría incluir atributos. */
export class PurgeError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'PurgeError';
  }
}

async function sendWrite(client: DynamoDBDocumentClient, table: string, write: PurgeWrite) {
  const versionCondition = (expect: number | null) =>
    expect === null
      ? 'attribute_exists(pk) AND attribute_not_exists(#version)'
      : 'attribute_exists(pk) AND #version = :version';
  if (write.type === 'delete') {
    await client.send(
      new DeleteCommand({
        TableName: table,
        Key: { ...write.key },
        ConditionExpression: 'attribute_exists(pk)',
      }),
    );
    return;
  }
  if (write.type === 'put') {
    await client.send(
      new PutCommand({
        TableName: table,
        Item: write.item,
        ConditionExpression: versionCondition(write.expectVersion),
        ExpressionAttributeNames: { '#version': 'version' },
        ...(write.expectVersion !== null && {
          ExpressionAttributeValues: { ':version': write.expectVersion },
        }),
      }),
    );
    return;
  }
  const names = Object.fromEntries(write.attributes.map((name, i) => [`#r${i}`, name]));
  const remove = `REMOVE ${write.attributes.map((_, i) => `#r${i}`).join(', ')}`;
  const versioned = write.expectVersion !== null;
  const update = new UpdateCommand({
    TableName: table,
    Key: { ...write.key },
    // Solo quita atributos: un cambio concurrente de otro campo se conserva.
    UpdateExpression: versioned ? `SET #version = :next ${remove}` : remove,
    ConditionExpression: versioned
      ? 'attribute_exists(pk) AND #version = :version'
      : 'attribute_exists(pk)',
    ExpressionAttributeNames: { ...names, ...(versioned && { '#version': 'version' }) },
    ...(versioned && {
      ExpressionAttributeValues: {
        ':version': write.expectVersion,
        ':next': write.expectVersion! + 1,
      },
    }),
  });
  await client.send(update);
}

/**
 * Recorre toda la tabla con `Scan` paginado. `dry-run` y `verify` no escriben; `write` aplica cada
 * corrección con condición y, ante un conflicto, relee el ítem y vuelve a planificar.
 */
export async function runPurge(
  client: DynamoDBDocumentClient,
  table: string,
  options: PurgeOptions,
): Promise<PurgeReport> {
  const {
    mode,
    now = () => new Date(),
    maxAttempts = MAX_ATTEMPTS,
    pageSize,
    identifications,
  } = options;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const report: PurgeReport = {
    mode,
    table,
    scanned: 0,
    found: 0,
    applied: 0,
    partitions: {},
    manual: [],
    conflicts: [],
    ...(identifications && { links: [] }),
  };
  const listed = new Map<string, ListedStatus>();

  const record = (item: Item, plan: Exclude<ItemPlan, { kind: 'clean' }>) => {
    const partition = (report.partitions[safeKey(item).pk] ??= {
      items: 0,
      fix: 0,
      delete: 0,
      manual: 0,
      paths: {},
    });
    partition.items += 1;
    if (plan.kind === 'manual') partition.manual += 1;
    else if (plan.write.type === 'delete') partition.delete += 1;
    else partition.fix += 1;
    for (const path of new Set(plan.paths.map(safePath))) {
      partition.paths[path] = (partition.paths[path] ?? 0) + 1;
    }
    if (plan.kind === 'manual') report.manual.push(safeKey(item));
  };

  const read = async (key: ItemKey) => {
    const { Item } = await client.send(
      new GetCommand({ TableName: table, Key: { ...key }, ConsistentRead: true }),
    );
    return (Item as Item | undefined) ?? null;
  };

  /** `true` si esta corrida escribió la corrección. */
  const apply = async (
    first: Item,
    firstPlan: Extract<ItemPlan, { kind: 'fix' }>,
  ): Promise<boolean> => {
    let plan: ItemPlan = firstPlan;
    const key = { pk: first.pk, date: first.date };
    for (let attempt = 1; ; attempt += 1) {
      try {
        await sendWrite(client, table, plan.write);
        report.applied += 1;
        return true;
      } catch (error) {
        const name = errorName(error);
        const conflict = name === 'ConditionalCheckFailedException';
        if (!conflict && !TRANSIENT.has(name)) {
          throw new PurgeError(
            `Write failed on ${safeKey(key).pk}: ${name || 'unknown error'}`,
            error,
          );
        }
        if (attempt >= maxAttempts) {
          report.conflicts.push(safeKey(key));
          return false;
        }
        if (!conflict) await sleep(BACKOFF_MS * attempt);
        const current = await read(key);
        // Otro proceso lo borró o ya lo dejó limpio: no queda nada que hacer.
        if (!current) return false;
        const next = planItem(current, now().toISOString(), identifications);
        if (next.kind === 'clean') return false;
        if (next.kind === 'manual') {
          report.manual.push(safeKey(key));
          return false;
        }
        plan = next;
      }
    }
  };

  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(
      new ScanCommand({
        TableName: table,
        ConsistentRead: true,
        ...(pageSize && { Limit: pageSize }),
        ...(startKey && { ExclusiveStartKey: startKey }),
      }),
    );
    for (const raw of page.Items ?? []) {
      const item = raw as Item;
      report.scanned += 1;
      const plan = planItem(item, now().toISOString(), identifications);
      const isLink = item.pk === 'LINK' && item.date.startsWith('spotify#');
      const planned = isLink ? plannedFor(identifications, item.date) : undefined;
      if (plan.kind === 'clean') {
        if (planned) listed.set(planned.recordingId, ownStatus(item, planned));
        continue;
      }
      report.found += 1;
      record(item, plan);
      if (report.links && isLink && plan.kind === 'fix' && plan.write.type === 'put') {
        const data = plan.write.item.data as Record<string, unknown>;
        report.links.push({
          recordingId: item.date.slice('spotify#'.length),
          identification: data.identification as LinkOutcome['identification'],
          ...(Array.isArray(data.tolerate) && { tolerate: data.tolerate as string[] }),
          from: planned ? 'file' : 'default',
        });
      }
      let written = false;
      if (mode === 'write' && plan.kind === 'fix') written = await apply(item, plan);
      if (planned) {
        listed.set(
          planned.recordingId,
          plan.kind === 'manual'
            ? 'manual'
            : mode !== 'write'
              ? 'purge'
              : written
                ? 'applied'
                : 'unresolved',
        );
      }
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  if (identifications) {
    report.identifications = {
      apply: [...identifications.apply.values()].map((planned) => {
        const status = listed.get(planned.recordingId) ?? 'missing';
        return {
          ...planned,
          status,
          ...(status === 'link' && { command: linkCommandOf(planned) }),
        };
      }),
      pending: identifications.pending,
    };
  }
  return report;
}

/** Un `LINK` ya propio: ¿tiene la identificación del archivo? */
function ownStatus(item: Item, planned: PlannedIdentification): ListedStatus {
  const data = isRecord(item.data) ? item.data : {};
  const tolerate = Array.isArray(data.tolerate) ? [...(data.tolerate as string[])].sort() : [];
  const same =
    data.identification === planned.identification &&
    tolerate.join(',') === (planned.tolerate ?? []).join(',');
  return same ? 'ok' : 'link';
}

const UNSETTLED: ListedStatus[] = ['link', 'missing', 'manual', 'unresolved'];

/** Código de salida: `verify` falla si quedó algo; `write`, si quedó algo sin resolver. */
export function exitCodeOf(report: PurgeReport): number {
  const listed = report.identifications?.apply ?? [];
  if (report.mode === 'verify') {
    return report.found > 0 || listed.some((entry) => entry.status !== 'ok') ? 1 : 0;
  }
  if (report.mode === 'write') {
    const unsettled = listed.some((entry) => UNSETTLED.includes(entry.status));
    return report.manual.length + report.conflicts.length > 0 || unsettled ? 2 : 0;
  }
  return 0;
}

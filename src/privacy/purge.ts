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

/** Enlace legado → forma propia: identificado, con `linkedAt` y sin nada del proveedor. */
function planLink(item: Item, paths: string[], version: number | null): ItemPlan {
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
  if (data.identification !== 'verified' && data.identification !== 'accepted') {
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
export function planItem(item: Item, now: string): ItemPlan {
  const paths = findSpotifyData(item);
  if (paths.length === 0) return { kind: 'clean' };
  const { pk, date } = item;
  const key = { pk, date };
  const version = versionOf(item);
  if (isLegacyIdKey(pk, date)) return { kind: 'fix', paths, write: { type: 'delete', key } };
  // Una clave del ítem con forma de Spotify no se puede reescribir sin conocer la partición.
  if (paths.includes('pk') || paths.includes('date')) return { kind: 'manual', paths };
  if (pk === 'LINK' && date.startsWith('spotify#')) return planLink(item, paths, version);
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
}

export interface PurgeOptions {
  mode: PurgeMode;
  now?: () => Date;
  /** Intentos por ítem ante conflicto de versión o limitación transitoria. */
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  pageSize?: number;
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
  const { mode, now = () => new Date(), maxAttempts = MAX_ATTEMPTS, pageSize } = options;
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
  };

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

  const apply = async (first: Item, firstPlan: Extract<ItemPlan, { kind: 'fix' }>) => {
    let plan: ItemPlan = firstPlan;
    const key = { pk: first.pk, date: first.date };
    for (let attempt = 1; ; attempt += 1) {
      try {
        await sendWrite(client, table, plan.write);
        report.applied += 1;
        return;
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
          return;
        }
        if (!conflict) await sleep(BACKOFF_MS * attempt);
        const current = await read(key);
        // Otro proceso lo borró o ya lo dejó limpio: no queda nada que hacer.
        if (!current) return;
        const next = planItem(current, now().toISOString());
        if (next.kind === 'clean') return;
        if (next.kind === 'manual') {
          report.manual.push(safeKey(key));
          return;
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
      const plan = planItem(item, now().toISOString());
      if (plan.kind === 'clean') continue;
      report.found += 1;
      record(item, plan);
      if (mode === 'write' && plan.kind === 'fix') await apply(item, plan);
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return report;
}

/** Código de salida: `verify` falla si quedó algo; `write`, si quedó algo sin resolver. */
export function exitCodeOf(report: PurgeReport): number {
  if (report.mode === 'verify') return report.found > 0 ? 1 : 0;
  if (report.mode === 'write') return report.manual.length + report.conflicts.length > 0 ? 2 : 0;
  return 0;
}

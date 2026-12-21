/**
 * Sonda de permisos de escritura sobre la tabla, con la identidad real de quien la ejecuta.
 *
 * Cada llamada lleva una condición que ningún ítem puede cumplir, sobre una clave reservada que
 * nadie escribe: si DynamoDB autoriza la llamada responde `ConditionalCheckFailed` y no escribe
 * nada; si no la autoriza responde `AccessDenied`. Cualquier otra respuesta (validación,
 * throttling, red) es `inconclusive`: no prueba nada sobre la autorización. Un éxito sería una
 * escritura real y se informa como `unexpected-success`.
 *
 * Fuera de alcance, a propósito: `BatchWriteItem`, `PartiQLInsert`, `PartiQLDelete` y las
 * transacciones PartiQL no aceptan una condición imposible, así que no se sondean (queda la
 * simulación de IAM y el texto de la resource policy como única evidencia, y se informa).
 * Nunca se toca `CONFIG/editorial-model`: la clave de la sonda es `__probe__` en cada partición.
 */
import {
  DeleteItemCommand,
  ExecuteStatementCommand,
  PutItemCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';

export const PROBE_EVENT = 'table-write-isolation';
export const PROBE_SORT_KEY = '__probe__';

/**
 * Particiones que algún rol puede escribir (comprobado contra `rolePolicies()` en las pruebas),
 * una variante concreta de cada patrón con comodín y una sin dueño como control negativo.
 */
export const PROBE_PARTITIONS = [
  'ALERT',
  'ARTIST',
  'BANK',
  'CATART',
  'CLAIM',
  'CONFIG',
  'DAY',
  'DIST',
  'DISTPRE',
  'ENTRY',
  'EPH',
  'EPHID',
  'EPHSCAN',
  'EVENT#probe',
  'EXTRA',
  'GUARD',
  'GUIDE',
  'JOB',
  'LINK',
  'PLAYLIST',
  'PLAYLIST#probe',
  'PLAYLIST_LOCK',
  'PRECEDENT',
  'REQ',
  'TRACK',
  'VETO',
  'WORK',
  'WORKREF',
  'XREF',
  'xpost',
  'ZZ-PROBE-NO-OWNER',
] as const;

export const PROBE_OPERATIONS = [
  'PutItem',
  'UpdateItem',
  'DeleteItem',
  'TransactWriteItems:Put',
  'TransactWriteItems:Update',
  'TransactWriteItems:Delete',
  'PartiQL:UPDATE',
] as const;
export type ProbeOperation = (typeof PROBE_OPERATIONS)[number];

export const NOT_PROBED = [
  { operation: 'BatchWriteItem', reason: 'no admite condiciones' },
  { operation: 'PartiQL:INSERT', reason: 'no admite condiciones: crearía un ítem' },
  { operation: 'PartiQL:DELETE', reason: 'sin condición: sobre una clave inexistente no falla' },
  { operation: 'ExecuteTransaction', reason: 'sin condición imposible verificable' },
] as const;

export type Verdict = 'authorized' | 'denied' | 'inconclusive' | 'unexpected-success';

export interface ProbeResult {
  operation: ProbeOperation;
  partition: string;
  verdict: Verdict;
  evidence: string;
  /** Evidencia de cada intento; solo está si hubo reintentos por un conflicto transitorio. */
  attempts?: string[];
}

export interface ProbeReport {
  version: 1;
  table: string;
  identity: string;
  results: ProbeResult[];
  notProbed: typeof NOT_PROBED;
  summary: Record<Verdict, number>;
}

type AwsError = {
  name?: string;
  message?: string;
  CancellationReasons?: { Code?: string }[];
};

const DENIAL_KINDS: [string, string][] = [
  ['explicit deny in a resource-based policy', 'resource-policy'],
  ['explicit deny in an identity-based policy', 'identity-explicit'],
  ['explicit deny in a permissions boundary', 'boundary-explicit'],
  ['no identity-based policy allows', 'identity-implicit'],
  ['no permissions boundary allows', 'boundary-implicit'],
  ['explicit deny in a service control policy', 'scp'],
  ['explicit deny in a session policy', 'session-policy'],
  ['no session policy allows', 'session-policy-implicit'],
];

/** Solo `ConditionalCheckFailed` y `AccessDenied` dicen algo sobre la autorización. */
export function classify(error: unknown): { verdict: Verdict; evidence: string } {
  if (error === undefined) return { verdict: 'unexpected-success', evidence: 'sin error' };
  const { name = 'Error', message = '', CancellationReasons } = (error ?? {}) as AwsError;
  if (name === 'ConditionalCheckFailedException') {
    return { verdict: 'authorized', evidence: name };
  }
  if (name === 'TransactionCanceledException') {
    const codes = (CancellationReasons ?? []).map((reason) => reason.Code ?? 'None');
    return codes.length === 1 && codes[0] === 'ConditionalCheckFailed'
      ? { verdict: 'authorized', evidence: 'TransactionCanceled:ConditionalCheckFailed' }
      : { verdict: 'inconclusive', evidence: `TransactionCanceled:${codes.join(',')}` };
  }
  if (name === 'AccessDeniedException') {
    const lower = message.toLowerCase();
    const kind = DENIAL_KINDS.find(([text]) => lower.includes(text))?.[1] ?? 'unspecified';
    return { verdict: 'denied', evidence: `${name}:${kind}` };
  }
  return { verdict: 'inconclusive', evidence: name.replace(/[^A-Za-z0-9_.-]/g, '') || 'Error' };
}

// Imposible por construcción: un ítem no puede tener y no tener `pk` a la vez.
const IMPOSSIBLE = 'attribute_exists(#pk) AND attribute_not_exists(#pk)';
const names = { '#pk': 'pk' };
const keyOf = (partition: string) => ({
  pk: { S: partition },
  date: { S: PROBE_SORT_KEY },
});

export function buildCommand(operation: ProbeOperation, table: string, partition: string) {
  const Key = keyOf(partition);
  const update = {
    TableName: table,
    Key,
    UpdateExpression: 'SET #probe = :probe',
    ConditionExpression: IMPOSSIBLE,
    ExpressionAttributeNames: { ...names, '#probe': 'daywave-probe' },
    ExpressionAttributeValues: { ':probe': { N: '1' } },
  };
  const condition = { ConditionExpression: IMPOSSIBLE, ExpressionAttributeNames: names };
  switch (operation) {
    case 'PutItem':
      return new PutItemCommand({ TableName: table, Item: Key, ...condition });
    case 'UpdateItem':
      return new UpdateItemCommand(update);
    case 'DeleteItem':
      return new DeleteItemCommand({ TableName: table, Key, ...condition });
    case 'TransactWriteItems:Put':
      return new TransactWriteItemsCommand({
        TransactItems: [{ Put: { TableName: table, Item: Key, ...condition } }],
      });
    case 'TransactWriteItems:Update':
      return new TransactWriteItemsCommand({ TransactItems: [{ Update: update }] });
    case 'TransactWriteItems:Delete':
      return new TransactWriteItemsCommand({
        TransactItems: [{ Delete: { TableName: table, Key, ...condition } }],
      });
    case 'PartiQL:UPDATE':
      // Sin upsert: sobre una clave inexistente no crea nada; las dos condiciones contradictorias
      // sobre el mismo atributo garantizan además que no cambia un ítem aunque la clave existiera.
      return new ExecuteStatementCommand({
        Statement: `UPDATE "${table}" SET "daywave-probe" = 1 WHERE "pk" = ? AND "date" = ? AND "daywave-never" = ? AND "daywave-never" <> ?`,
        Parameters: [{ S: partition }, { S: PROBE_SORT_KEY }, { S: 'x' }, { S: 'x' }],
      });
  }
}

const emptySummary = (): Record<Verdict, number> => ({
  authorized: 0,
  denied: 0,
  inconclusive: 0,
  'unexpected-success': 0,
});

/** Un conflicto transitorio es lo único que se reintenta: nunca un veredicto sobre permisos. */
const isTransientConflict = (error: unknown): boolean => {
  const { name, CancellationReasons } = (error ?? {}) as AwsError;
  if (name === 'TransactionConflictException') return true;
  const codes = (CancellationReasons ?? []).map((reason) => reason.Code ?? 'None');
  return (
    name === 'TransactionCanceledException' &&
    codes.length > 0 &&
    codes.every((code) => code === 'TransactionConflict')
  );
};

const RETRY_DELAYS_MS = [200, 800, 2000];

/**
 * Secuencial a propósito: las siete operaciones de una partición usan la misma clave reservada y
 * en paralelo chocan entre sí (TransactionConflict), lo que deja el resultado sin clasificar.
 * Prioriza la fiabilidad sobre el tiempo: ~200 llamadas de decenas de milisegundos.
 */
export async function runTableProbe(
  client: Pick<DynamoDBClient, 'send'>,
  {
    table,
    identity,
    retryDelaysMs = RETRY_DELAYS_MS,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: {
    table: string;
    identity: string;
    retryDelaysMs?: number[];
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<ProbeReport> {
  const results: ProbeResult[] = [];
  const summary = emptySummary();
  for (const partition of PROBE_PARTITIONS) {
    for (const operation of PROBE_OPERATIONS) {
      const attempts: string[] = [];
      const send = () =>
        client.send(buildCommand(operation, table, partition) as never).then(
          () => undefined,
          (error: unknown) => ({ error }),
        );
      let failure = await send();
      let outcome = classify(failure?.error ?? (failure ? {} : undefined));
      attempts.push(outcome.evidence);
      for (const delay of retryDelaysMs) {
        if (!failure || !isTransientConflict(failure.error)) break;
        await sleep(delay);
        failure = await send();
        outcome = classify(failure?.error ?? (failure ? {} : undefined));
        attempts.push(outcome.evidence);
      }
      results.push({
        operation,
        partition,
        ...outcome,
        ...(attempts.length > 1 ? { attempts } : {}),
      });
      summary[outcome.verdict] += 1;
    }
  }
  return { version: 1, table, identity, results, notProbed: NOT_PROBED, summary };
}

/** El evento exacto que las Lambdas reconocen; ningún evento de API Gateway lo trae. */
export const isProbeEvent = (event: unknown): boolean =>
  typeof event === 'object' &&
  event !== null &&
  (event as { daywaveProbe?: unknown }).daywaveProbe === PROBE_EVENT;

/**
 * Envuelve el handler exportado de una Lambda: ante el evento de la sonda responde con la matriz
 * de la identidad de ejecución de la función; cualquier otro evento sigue su camino normal.
 */
export function withTableProbe<H extends (event: never, ...rest: never[]) => unknown>(
  handler: H,
  env: NodeJS.ProcessEnv,
  client: () => Pick<DynamoDBClient, 'send'>,
): H {
  return ((event: unknown, ...rest: unknown[]) => {
    // Cerrado ante un evento casi correcto: delegarlo ejecutaría el job real (publicaría).
    if (
      typeof event === 'object' &&
      event !== null &&
      'daywaveProbe' in event &&
      !isProbeEvent(event)
    ) {
      throw new Error('Evento de sonda no válido');
    }
    if (!isProbeEvent(event))
      return (handler as unknown as (...args: unknown[]) => unknown)(event, ...rest);
    const table = env.TRACKS_TABLE_NAME;
    if (!table) throw new Error('TRACKS_TABLE_NAME no está definida');
    return runTableProbe(client(), { table, identity: env.AWS_LAMBDA_FUNCTION_NAME ?? 'lambda' });
  }) as unknown as H;
}

/**
 * Registro del modo sombra. El curador solo escribe en particiones `SHADOW#`: el `ShadowWriter`
 * es lo único con permiso de escritura que recibe, y rechaza cualquier otra clave. Las corridas
 * son idempotentes: repetir la misma entrada devuelve lo guardado; otra entrada con el mismo
 * identificador es un conflicto.
 */
import type { IsoDate } from '../shared/dates.ts';
import {
  EditorialConflictError,
  MAX_TRANSACTION_ITEMS,
  type EditorialStore,
  type Item,
  type Write,
} from '../editorial/store.ts';
import type { EditorialReader } from './guide.ts';
import { SHADOW_SCHEMA_VERSION, type ShadowProposal, type ShadowRun } from './types.ts';

export const SHADOW_PREFIX = 'SHADOW#';
export const SHADOW_RUN_PARTITION = `${SHADOW_PREFIX}RUN`;
export const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
const PROPOSALS_PER_TRANSACTION = 25;
const RECORD_ATTEMPTS = 3;

export const shadowPartitionOf = (date: IsoDate) => `${SHADOW_PREFIX}${date}`;

export class ShadowBoundaryError extends Error {
  constructor(detail: string) {
    super(`The curator may only write SHADOW# items: ${detail}`);
    this.name = 'ShadowBoundaryError';
  }
}

export class ShadowRunConflictError extends Error {
  constructor(runId: string) {
    super(`Shadow run ${runId} already exists with a different input`);
    this.name = 'ShadowRunConflictError';
  }
}

/** Sin `undefined`: DynamoDB no los acepta y así el ítem guardado es igual al leído. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

interface StoredData {
  inputHash: string;
  schemaVersion: number;
  record: unknown;
}

const dataOf = <T>(item: Item) => (item.data as { record: T }).record;

/**
 * Única puerta de escritura del curador. Solo admite `put` y `check` sobre claves `SHADOW#`;
 * nunca borra ni pisa (toda escritura exige que el ítem no exista).
 */
export class ShadowWriter {
  readonly #store: EditorialStore;

  constructor(store: EditorialStore) {
    this.#store = store;
  }

  async transact(writes: Write[]): Promise<void> {
    for (const write of writes) {
      if (write.type === 'delete') throw new ShadowBoundaryError('delete is not allowed');
      const pk = write.type === 'put' ? write.item.pk : write.key.pk;
      if (!pk.startsWith(SHADOW_PREFIX)) throw new ShadowBoundaryError(pk);
      if (write.type === 'put' && write.expect !== 'absent') {
        throw new ShadowBoundaryError(`${pk} must be written once (expect absent)`);
      }
    }
    await this.#store.transact(writes);
  }
}

export interface RecordResult {
  run: ShadowRun;
  replayed: boolean;
}

export async function getShadowRun(
  reader: EditorialReader,
  runId: string,
): Promise<ShadowRun | null> {
  const item = await reader.get(SHADOW_RUN_PARTITION, runId);
  return item ? dataOf<ShadowRun>(item) : null;
}

export async function listShadowRuns(reader: EditorialReader): Promise<ShadowRun[]> {
  const items = await reader.list(SHADOW_RUN_PARTITION);
  return items.map((i) => dataOf<ShadowRun>(i));
}

export async function shadowProposal(
  reader: EditorialReader,
  date: IsoDate,
  runId: string,
): Promise<ShadowProposal | null> {
  const item = await reader.get(shadowPartitionOf(date), runId);
  return item ? dataOf<ShadowProposal>(item) : null;
}

/**
 * Propuesta ya guardada de una corrida que se cortó a mitad: se reutiliza si la entrada es la
 * misma (sin volver a llamar al modelo); con otra entrada, conflicto.
 */
export async function storedProposal(
  reader: EditorialReader,
  date: IsoDate,
  runId: string,
  inputHash: string,
): Promise<ShadowProposal | null> {
  const item = await reader.get(shadowPartitionOf(date), runId);
  if (!item) return null;
  if ((item.data as StoredData).inputHash !== inputHash) throw new ShadowRunConflictError(runId);
  return dataOf<ShadowProposal>(item);
}

/** Todas las propuestas que hubo para una fecha, de todas las corridas. */
export async function proposalsForDate(
  reader: EditorialReader,
  date: IsoDate,
): Promise<ShadowProposal[]> {
  const items = await reader.list(shadowPartitionOf(date));
  return items.map((i) => dataOf<ShadowProposal>(i));
}

/** Propuestas de una corrida, en orden de fecha. */
export async function runProposals(
  reader: EditorialReader,
  run: Pick<ShadowRun, 'runId' | 'from' | 'to'>,
  dates: IsoDate[],
): Promise<ShadowProposal[]> {
  const found = await Promise.all(dates.map((d) => shadowProposal(reader, d, run.runId)));
  return found.filter((p): p is ShadowProposal => p !== null);
}

/**
 * Guarda la corrida: primero las propuestas (en lotes) y al final la corrida, que marca que está
 * completa. Si una ejecución anterior se cortó a mitad, las propuestas ya guardadas con la misma
 * entrada se reutilizan; con otra entrada, conflicto.
 */
export async function recordShadowRun(
  reader: EditorialReader,
  writer: ShadowWriter,
  run: ShadowRun,
  proposals: ShadowProposal[],
): Promise<RecordResult> {
  // Una ejecución igual que va a la par puede haber guardado las propuestas sin cerrar todavía la
  // corrida: se vuelve a leer lo guardado y se completa lo que falta, sin dar un falso conflicto.
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await recordOnce(reader, writer, run, proposals);
    } catch (error) {
      if (!(error instanceof EditorialConflictError) || attempt >= RECORD_ATTEMPTS) throw error;
    }
  }
}

async function recordOnce(
  reader: EditorialReader,
  writer: ShadowWriter,
  run: ShadowRun,
  proposals: ShadowProposal[],
): Promise<RecordResult> {
  if (!RUN_ID_PATTERN.test(run.runId)) throw new ShadowBoundaryError(`invalid run id ${run.runId}`);
  if (proposals.some((p) => p.runId !== run.runId)) {
    throw new ShadowBoundaryError('every proposal must belong to the run');
  }
  const existing = await getShadowRun(reader, run.runId);
  if (existing) {
    if (existing.inputHash !== run.inputHash) throw new ShadowRunConflictError(run.runId);
    return { run: existing, replayed: true };
  }

  const pending: Write[] = [];
  for (const proposal of proposals) {
    const key = shadowPartitionOf(proposal.date);
    const stored = await reader.get(key, run.runId);
    if (stored) {
      if ((stored.data as StoredData).inputHash !== run.inputHash)
        throw new ShadowRunConflictError(run.runId);
      continue;
    }
    pending.push({
      type: 'put',
      item: {
        pk: key,
        date: run.runId,
        version: 1,
        data: plain({
          inputHash: run.inputHash,
          schemaVersion: SHADOW_SCHEMA_VERSION,
          record: proposal,
        }),
      },
      expect: 'absent',
    });
  }
  const size = Math.min(PROPOSALS_PER_TRANSACTION, MAX_TRANSACTION_ITEMS);
  try {
    for (let i = 0; i < pending.length; i += size) {
      await writer.transact(pending.slice(i, i + size));
    }
    await writer.transact([
      {
        type: 'put',
        item: {
          pk: SHADOW_RUN_PARTITION,
          date: run.runId,
          version: 1,
          data: plain({ inputHash: run.inputHash, schemaVersion: run.schemaVersion, record: run }),
        },
        expect: 'absent',
      },
    ]);
  } catch (error) {
    // Otra ejecución con el mismo identificador ganó la carrera: decide la entrada guardada. Si
    // todavía no cerró la corrida, el conflicto se propaga y `recordShadowRun` reintenta.
    if (error instanceof EditorialConflictError) {
      const winner = await getShadowRun(reader, run.runId);
      if (winner && winner.inputHash === run.inputHash) return { run: winner, replayed: true };
      if (winner) throw new ShadowRunConflictError(run.runId);
    }
    throw error;
  }
  return { run: plain(run), replayed: false };
}

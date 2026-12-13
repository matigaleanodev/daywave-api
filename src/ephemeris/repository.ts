/**
 * Persistencia de efemérides sobre la tabla editorial. `EPH/MM-DD#<id>` guarda el registro y
 * `EPHID/<id>` es el guardián de identidad (alta condicional = sin duplicados) y el puntero a la
 * clave vigente, que cambia si se corrige la fecha. Toda escritura pasa por `EPHID`, así dos
 * procesos que tocan el mismo registro chocan aunque uno haya movido la clave.
 */
import type { IsoDate } from '../shared/dates.ts';
import type { EditorialStore } from '../editorial/store.ts';
import type { UnitOfWork } from '../editorial/unit-of-work.ts';
import {
  EPHEMERIS_ID_PARTITION,
  EPHEMERIS_PARTITION,
  classify,
  occurrencesBetween,
  sortKeyOf,
  type Ephemeris,
  type Occurrence,
  type PriorityDecision,
} from './model.ts';

/** `key`: registro vigente. `aliasOf`: identidad absorbida por otra (obra fusionada). */
export interface EphemerisPointer {
  key?: string;
  aliasOf?: string;
}

export interface OccurrenceView extends Occurrence {
  ephemeris: Ephemeris;
  priority?: PriorityDecision;
}

/** Más días no hacen falta: la recopilación mira 90 hacia adelante. */
export const MAX_RANGE_DAYS = 366;
const MAX_ALIAS_HOPS = 5;

const dayKeyRange = (mmdd: string) => ({ from: `${mmdd}#`, to: `${mmdd}#￿` });

async function resolveKey(
  read: (pk: string, key: string) => Promise<EphemerisPointer | undefined>,
  id: string,
): Promise<{ id: string; key: string } | undefined> {
  let current = id;
  for (let hop = 0; hop <= MAX_ALIAS_HOPS; hop += 1) {
    const pointer = await read(EPHEMERIS_ID_PARTITION, current);
    if (!pointer) return undefined;
    if (pointer.key) return { id: current, key: pointer.key };
    if (!pointer.aliasOf) return undefined;
    current = pointer.aliasOf;
  }
  return undefined;
}

export function createEphemerisRepository(store: EditorialStore) {
  const read = async <T>(pk: string, key: string) =>
    ((await store.get(pk, key))?.data as T | undefined) ?? undefined;

  async function listAll(): Promise<Ephemeris[]> {
    return (await store.list(EPHEMERIS_PARTITION)).map((item) => item.data as Ephemeris);
  }

  return {
    /** Sigue alias. `version` es la del ítem `EPH`; la versión pública es `revision`. */
    async get(id: string): Promise<{ ephemeris: Ephemeris; key: string } | null> {
      const found = await resolveKey(read<EphemerisPointer>, id);
      if (!found) return null;
      const ephemeris = await read<Ephemeris>(EPHEMERIS_PARTITION, found.key);
      return ephemeris ? { ephemeris, key: found.key } : null;
    },

    listAll,

    /** Registros de un día (`MM-DD`); `MM-00` y `00-00` son los de menor precisión. */
    async listDay(mmdd: string): Promise<Ephemeris[]> {
      return (await store.list(EPHEMERIS_PARTITION, dayKeyRange(mmdd))).map(
        (item) => item.data as Ephemeris,
      );
    },

    /** Ocurrencias concretas del tramo, ordenadas por fecha e id. Solo datos persistidos. */
    async occurrences(from: IsoDate, to: IsoDate): Promise<OccurrenceView[]> {
      if (to < from) return [];
      const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
      if (days > MAX_RANGE_DAYS) throw new RangeError(`Tramo mayor a ${MAX_RANGE_DAYS} días`);
      return (await listAll())
        .flatMap((ephemeris) =>
          occurrencesBetween(ephemeris, from, to).map((occurrence) => {
            const priority = classify(ephemeris, occurrence.editorialYear, {});
            return { ...occurrence, ephemeris, ...(priority && { priority }) };
          }),
        )
        .sort((a, b) => a.date.localeCompare(b.date) || a.ephemerisId.localeCompare(b.ephemerisId));
    },
  };
}
export type EphemerisRepository = ReturnType<typeof createEphemerisRepository>;

/**
 * Lectura dentro de una unidad de trabajo: el puntero y el registro quedan condicionados por
 * versión en la transacción de quien llama (reservas, excepciones, reverificación).
 */
export async function stageGet(
  uow: UnitOfWork,
  id: string,
): Promise<{ ephemeris: Ephemeris; key: string } | undefined> {
  const found = await resolveKey((pk, key) => uow.get<EphemerisPointer>(pk, key), id);
  if (!found) return undefined;
  const ephemeris = await uow.get<Ephemeris>(EPHEMERIS_PARTITION, found.key);
  return ephemeris ? { ephemeris, key: found.key } : undefined;
}

/**
 * Prepara el alta o el cambio de un registro. Si la fecha cambió, borra la clave anterior y crea
 * la nueva (condición: no existe). El puntero se reescribe siempre.
 */
export async function stagePut(
  uow: UnitOfWork,
  ephemeris: Ephemeris,
  previousKey?: string,
): Promise<string> {
  const key = sortKeyOf(ephemeris);
  if (previousKey && previousKey !== key) await uow.delete(EPHEMERIS_PARTITION, previousKey);
  await uow.put(EPHEMERIS_PARTITION, key, ephemeris);
  await uow.put(EPHEMERIS_ID_PARTITION, ephemeris.id, { key } satisfies EphemerisPointer);
  return key;
}

/** Otra identidad (de una obra fusionada) apunta a un registro existente. */
export async function stageAlias(uow: UnitOfWork, aliasId: string, targetId: string) {
  await uow.put(EPHEMERIS_ID_PARTITION, aliasId, { aliasOf: targetId } satisfies EphemerisPointer);
}

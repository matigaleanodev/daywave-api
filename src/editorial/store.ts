/** Puerto de persistencia editorial: lecturas y una escritura condicional todo o nada. */

export interface Key {
  pk: string;
  date: string;
}
export interface Item extends Key {
  version?: number;
  [field: string]: unknown;
}

/** `number`: el ítem debe seguir en esa versión. `absent`: no debe existir. */
export type Expectation = number | 'absent';

export type Write =
  | { type: 'put'; item: Item; expect?: Expectation }
  | { type: 'delete'; key: Key }
  | { type: 'check'; key: Key; expect: Expectation };

export const MAX_TRANSACTION_ITEMS = 100;

export class EditorialConflictError extends Error {
  constructor(detail: string) {
    super(`Editorial write conflict: ${detail}`);
    this.name = 'EditorialConflictError';
  }
}

export interface EditorialStore {
  get(pk: string, date: string): Promise<Item | null>;
  /** Toda la partición, o el rango inclusivo de claves de orden. */
  list(pk: string, range?: { from: string; to: string }): Promise<Item[]>;
  /** Todo o nada; lanza `EditorialConflictError` si una condición no se cumple. */
  transact(writes: Write[]): Promise<void>;
}

export const keyOfWrite = (write: Write): Key =>
  write.type === 'put' ? { pk: write.item.pk, date: write.item.date } : write.key;

export const itemId = ({ pk, date }: Key) => `${pk}\u0000${date}`;

export class InMemoryEditorialStore implements EditorialStore {
  readonly #items = new Map<string, Item>();
  /** Versiones de ítems que viven en otro repositorio (obras del catálogo). */
  readonly #external: (pk: string, date: string) => Promise<Item | null>;

  constructor(
    items: readonly Item[] = [],
    external: (pk: string, date: string) => Promise<Item | null> = () => Promise.resolve(null),
  ) {
    for (const item of items) this.#items.set(itemId(item), structuredClone(item));
    this.#external = external;
  }

  async get(pk: string, date: string) {
    const item = this.#items.get(itemId({ pk, date })) ?? (await this.#external(pk, date));
    return structuredClone(item);
  }

  list(pk: string, range?: { from: string; to: string }) {
    const items = [...this.#items.values()]
      .filter((i) => i.pk === pk && (!range || (i.date >= range.from && i.date <= range.to)))
      .sort((a, b) => a.date.localeCompare(b.date));
    return Promise.resolve(structuredClone(items));
  }

  async transact(writes: Write[]) {
    if (writes.length > MAX_TRANSACTION_ITEMS) {
      // No es un conflicto: reintentar no lo resuelve.
      throw new Error(`La operación toca ${writes.length} ítems y supera una transacción`);
    }
    if (new Set(writes.map((w) => itemId(keyOfWrite(w)))).size !== writes.length) {
      throw new Error('Two operations on the same item in one transaction');
    }
    const outside = new Map<string, Item | null>();
    for (const write of writes) {
      const key = keyOfWrite(write);
      outside.set(itemId(key), await this.#external(key.pk, key.date));
    }
    // Desde aquí es síncrono: comprobar y aplicar no se intercalan con otra transacción.
    for (const write of writes) {
      const expect = write.type === 'delete' ? undefined : write.expect;
      if (expect === undefined) continue;
      const id = itemId(keyOfWrite(write));
      const current = this.#items.get(id) ?? outside.get(id);
      const ok = expect === 'absent' ? !current : current?.version === expect;
      if (!ok) throw new EditorialConflictError(keyOfWrite(write).pk);
    }
    for (const write of writes) {
      if (write.type === 'put')
        this.#items.set(itemId(keyOfWrite(write)), structuredClone(write.item));
      if (write.type === 'delete') this.#items.delete(itemId(write.key));
    }
  }

  snapshot(): Item[] {
    return structuredClone([...this.#items.values()]);
  }
}

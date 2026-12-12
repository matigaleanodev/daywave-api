/**
 * Lecturas puntuales con verificación al escribir: todo ítem leído por clave se condiciona en la
 * misma transacción (se escriba o no), así una decisión nunca se guarda sobre datos viejos.
 * Las listas no se verifican: las protege un ítem guardián por artista, título y obra.
 */
import {
  itemId,
  keyOfWrite,
  type EditorialStore,
  type Item,
  type Key,
  type Write,
} from './store.ts';

/** La proyección pública no lleva versión: la protege la versión de su día. */
const UNVERSIONED = 'TRACK';

export class UnitOfWork {
  readonly #store: EditorialStore;
  readonly #read = new Map<string, { item: Item | null; key: Key }>();
  readonly #writes = new Map<string, Write>();

  constructor(store: EditorialStore) {
    this.#store = store;
  }

  async #load(pk: string, date: string) {
    const id = itemId({ pk, date });
    let cached = this.#read.get(id);
    if (!cached) {
      cached = { item: await this.#store.get(pk, date), key: { pk, date } };
      this.#read.set(id, cached);
    }
    return { id, cached };
  }

  /** El `data` del ítem, incluyendo lo que esta unidad ya dejó preparado. */
  async get<T>(pk: string, date: string): Promise<T | undefined> {
    const { id, cached } = await this.#load(pk, date);
    const staged = this.#writes.get(id);
    if (staged?.type === 'put') return structuredClone(staged.item.data as T);
    if (staged?.type === 'delete') return undefined;
    return structuredClone(cached.item?.data as T | undefined);
  }

  /** Ítem sin envoltorio (la proyección `TRACK`). */
  async getRaw(pk: string, date: string): Promise<Item | null> {
    return (await this.#load(pk, date)).cached.item;
  }

  async put(pk: string, date: string, data: unknown): Promise<void> {
    const { id, cached } = await this.#load(pk, date);
    const version = cached.item?.version ?? 0;
    this.#writes.set(id, {
      type: 'put',
      item: { pk, date, version: version + 1, data: JSON.parse(JSON.stringify(data)) as unknown },
      expect: cached.item ? version : 'absent',
    });
  }

  async putRaw(item: Item): Promise<void> {
    const { id, cached } = await this.#load(item.pk, item.date);
    const plain = JSON.parse(JSON.stringify(item)) as Item;
    this.#writes.set(id, {
      type: 'put',
      item: plain,
      ...(!cached.item && { expect: 'absent' as const }),
    });
  }

  async delete(pk: string, date: string): Promise<void> {
    const { id, cached } = await this.#load(pk, date);
    if (cached.item) this.#writes.set(id, { type: 'delete', key: { pk, date } });
    else this.#writes.delete(id);
  }

  writes(): Write[] {
    const written = new Set([...this.#writes.values()].map((w) => itemId(keyOfWrite(w))));
    const checks: Write[] = [...this.#read]
      .filter(([id, { key }]) => !written.has(id) && key.pk !== UNVERSIONED)
      .map(([, { item, key }]) => ({
        type: 'check',
        key,
        expect: item ? (item.version ?? 0) : 'absent',
      }));
    return [...this.#writes.values(), ...checks];
  }
}

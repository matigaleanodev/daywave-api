/**
 * Ensayo sobre un destino real: lee el destino y guarda las escrituras solo en memoria. Las
 * condiciones se comprueban contra lo que ya hay más lo ensayado, así que un dry-run choca con lo
 * mismo que chocaría la carga.
 */
import {
  CatalogConflictError,
  type CatalogCommit,
  type CatalogRepository,
} from '../catalog/repository.ts';
import type { Artist, Work } from '../catalog/types.ts';
import {
  EditorialConflictError,
  itemId,
  keyOfWrite,
  MAX_TRANSACTION_ITEMS,
  type EditorialStore,
  type Item,
  type Write,
} from './store.ts';

export class OverlayCatalog implements CatalogRepository {
  readonly #base: CatalogRepository;
  readonly #works = new Map<string, Work>();
  readonly #artists = new Map<string, Artist>();
  readonly #xrefs = new Map<string, string>();

  constructor(base: CatalogRepository) {
    this.#base = base;
  }

  /** Obra escrita durante el ensayo (no en el destino). */
  staged(id: string): Work | undefined {
    return structuredClone(this.#works.get(id));
  }

  async getWork(id: string) {
    return structuredClone(this.#works.get(id)) ?? this.#base.getWork(id);
  }

  async listWorks() {
    const works = new Map((await this.#base.listWorks()).map((w) => [w.id, w]));
    for (const [id, work] of this.#works) works.set(id, structuredClone(work));
    return [...works.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async getArtist(id: string) {
    return structuredClone(this.#artists.get(id)) ?? this.#base.getArtist(id);
  }

  async getXref(key: string) {
    return this.#xrefs.get(key) ?? this.#base.getXref(key);
  }

  isReferenced(workId: string) {
    return this.#base.isReferenced(workId);
  }

  async commit({ works = [], artists = [], xrefs = [], retiring = [], copy }: CatalogCommit) {
    for (const id of retiring) {
      if (await this.isReferenced(id)) throw new CatalogConflictError(`work ${id} is referenced`);
    }
    const stale = (current: { version: number } | null, next: { version: number }) =>
      copy ? current !== null : (current?.version ?? 0) !== next.version - 1;
    for (const work of works) {
      if (stale(await this.getWork(work.id), work))
        throw new CatalogConflictError(`work ${work.id}`);
    }
    for (const artist of artists) {
      if (stale(await this.getArtist(artist.id), artist)) {
        throw new CatalogConflictError(`artist ${artist.id}`);
      }
    }
    for (const xref of xrefs) {
      if ((await this.getXref(xref.key)) !== (copy ? null : (xref.expected ?? null))) {
        throw new CatalogConflictError(`xref ${xref.key}`);
      }
    }
    for (const work of works) this.#works.set(work.id, structuredClone(work));
    for (const artist of artists) this.#artists.set(artist.id, structuredClone(artist));
    for (const xref of xrefs) this.#xrefs.set(xref.key, xref.target);
  }
}

export class OverlayEditorialStore implements EditorialStore {
  readonly #base: EditorialStore;
  readonly #catalog: OverlayCatalog | undefined;
  /** `null`: borrado en el ensayo. */
  readonly #items = new Map<string, Item | null>();
  /** Escrituras ensayadas (sin contar comprobaciones). */
  writes = 0;

  constructor(base: EditorialStore, catalog?: OverlayCatalog) {
    this.#base = base;
    this.#catalog = catalog;
  }

  async get(pk: string, date: string) {
    const id = itemId({ pk, date });
    if (this.#items.has(id)) return structuredClone(this.#items.get(id) ?? null);
    const work = pk === 'WORK' ? this.#catalog?.staged(date) : undefined;
    if (work) return { pk, date, version: work.version, data: work };
    return this.#base.get(pk, date);
  }

  async list(pk: string, range?: { from: string; to: string }) {
    const items = new Map((await this.#base.list(pk, range)).map((i) => [itemId(i), i]));
    for (const [id, item] of this.#items) {
      const [itemPk, date] = id.split('\u0000') as [string, string];
      if (itemPk !== pk || (range && (date < range.from || date > range.to))) continue;
      if (item) items.set(id, structuredClone(item));
      else items.delete(id);
    }
    return [...items.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  async transact(writes: Write[]) {
    if (writes.length > MAX_TRANSACTION_ITEMS) {
      throw new Error(`La operación toca ${writes.length} ítems y supera una transacción`);
    }
    if (new Set(writes.map((w) => itemId(keyOfWrite(w)))).size !== writes.length) {
      throw new Error('Two operations on the same item in one transaction');
    }
    for (const write of writes) {
      const expect = write.type === 'delete' ? undefined : write.expect;
      if (expect === undefined) continue;
      const key = keyOfWrite(write);
      const current = await this.get(key.pk, key.date);
      const ok = expect === 'absent' ? !current : current?.version === expect;
      if (!ok) throw new EditorialConflictError(key.pk);
    }
    for (const write of writes) {
      if (write.type === 'check') continue;
      const key = keyOfWrite(write);
      this.#items.set(itemId(key), write.type === 'put' ? structuredClone(write.item) : null);
      this.writes += 1;
    }
  }
}

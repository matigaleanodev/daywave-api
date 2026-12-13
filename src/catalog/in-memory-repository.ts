import { CatalogConflictError, type CatalogCommit, type CatalogRepository } from './repository.ts';
import type { Artist, Work } from './types.ts';

export interface CatalogSnapshot {
  works: Work[];
  artists: Artist[];
  xrefs: Record<string, string>;
}

export class InMemoryCatalogRepository implements CatalogRepository {
  readonly #works = new Map<string, Work>();
  readonly #artists = new Map<string, Artist>();
  readonly #xrefs = new Map<string, string>();

  readonly #referenced: (workId: string) => Promise<boolean>;

  constructor(
    snapshot: CatalogSnapshot = { works: [], artists: [], xrefs: {} },
    referenced: (workId: string) => Promise<boolean> = () => Promise.resolve(false),
  ) {
    this.#referenced = referenced;
    for (const work of snapshot.works) this.#works.set(work.id, structuredClone(work));
    for (const artist of snapshot.artists) this.#artists.set(artist.id, structuredClone(artist));
    for (const [key, target] of Object.entries(snapshot.xrefs)) this.#xrefs.set(key, target);
  }

  async getWork(id: string) {
    return structuredClone(this.#works.get(id) ?? null);
  }

  async listWorks() {
    return structuredClone([...this.#works.values()].sort((a, b) => a.id.localeCompare(b.id)));
  }

  async getArtist(id: string) {
    return structuredClone(this.#artists.get(id) ?? null);
  }

  async getXref(key: string) {
    return this.#xrefs.get(key) ?? null;
  }

  isReferenced(workId: string) {
    return this.#referenced(workId);
  }

  async commit({ works = [], artists = [], xrefs = [], retiring = [], copy }: CatalogCommit) {
    for (const id of retiring)
      if (await this.#referenced(id)) throw new CatalogConflictError(`work ${id} is referenced`);
    const stale = (map: Map<string, { version: number }>, item: { id: string; version: number }) =>
      copy ? map.has(item.id) : (map.get(item.id)?.version ?? 0) !== item.version - 1;
    for (const work of works)
      if (stale(this.#works, work)) throw new CatalogConflictError(`work ${work.id}`);
    for (const artist of artists)
      if (stale(this.#artists, artist)) throw new CatalogConflictError(`artist ${artist.id}`);
    for (const xref of xrefs)
      if (this.#xrefs.get(xref.key) !== (copy ? undefined : xref.expected))
        throw new CatalogConflictError(`xref ${xref.key}`);
    for (const work of works) this.#works.set(work.id, structuredClone(work));
    for (const artist of artists) this.#artists.set(artist.id, structuredClone(artist));
    for (const xref of xrefs) this.#xrefs.set(xref.key, xref.target);
  }

  snapshot(): CatalogSnapshot {
    return structuredClone({
      works: [...this.#works.values()],
      artists: [...this.#artists.values()],
      xrefs: Object.fromEntries(this.#xrefs),
    });
  }
}

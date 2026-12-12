import type { Artist, Work } from './types.ts';

export interface XrefWrite {
  key: string;
  target: string;
  /** Destino que debe tener hoy; `undefined`: la clave no debe existir. */
  expected?: string;
}

/** Escritura atómica. `version` de cada entidad es la nueva; la anterior debe ser `version - 1`. */
export interface CatalogCommit {
  works?: Work[];
  artists?: Artist[];
  xrefs?: XrefWrite[];
  /** Obras que dejan de estar vigentes: no pueden tener referencias editoriales. */
  retiring?: string[];
  /**
   * Copia desde otro catálogo: cada entidad y referencia se guarda tal cual y solo si falta aquí,
   * sin exigir la versión anterior.
   */
  copy?: boolean;
}

export class CatalogConflictError extends Error {
  constructor(detail: string) {
    super(`Catalog write conflict: ${detail}`);
    this.name = 'CatalogConflictError';
  }
}

export interface CatalogRepository {
  getWork(id: string): Promise<Work | null>;
  listWorks(): Promise<Work[]>;
  getArtist(id: string): Promise<Artist | null>;
  getXref(key: string): Promise<string | null>;
  /** Si el modelo editorial (propuestas, reclamos o vetos) usa la obra. */
  isReferenced(workId: string): Promise<boolean>;
  /** Todo o nada. Lanza `CatalogConflictError` si alguna condición no se cumple. */
  commit(changes: CatalogCommit): Promise<void>;
}

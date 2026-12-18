/**
 * Fachadas de solo lectura que reciben las etapas del curador. No son solo tipos: son objetos
 * nuevos que no comparten referencia con el store ni con el catálogo reales, así que una etapa no
 * puede escribir aunque fuerce el tipo. Para simular escrituras (validación), las etapas
 * construyen `OverlayEditorialStore`/`OverlayCatalog` sobre estas fachadas.
 */
import type { CatalogRepository } from '../catalog/repository.ts';
import type { EditorialStore } from '../editorial/store.ts';
import type { EditorialReader } from './guide.ts';
import { ShadowBoundaryError } from './shadow-store.ts';

export function readOnlyStore(reader: EditorialReader): EditorialStore {
  return {
    get: (pk, date) => reader.get(pk, date),
    list: (pk, range) => reader.list(pk, range),
    transact: () => Promise.reject(new ShadowBoundaryError('read-only editorial store')),
  };
}

export function readOnlyCatalog(catalog: CatalogRepository): CatalogRepository {
  return {
    getWork: (id) => catalog.getWork(id),
    listWorks: () => catalog.listWorks(),
    getArtist: (id) => catalog.getArtist(id),
    getXref: (key) => catalog.getXref(key),
    isReferenced: (workId) => catalog.isReferenced(workId),
    commit: () => Promise.reject(new ShadowBoundaryError('read-only catalog')),
  };
}

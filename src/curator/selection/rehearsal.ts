/**
 * Ensayo en memoria sobre el destino real: lee la tabla y el catálogo, guarda todo en memoria. La
 * selección y la validación del curador corren acá. La base se envuelve en fachadas de solo
 * lectura (cierres, no el objeto real): aunque algo intente escribir, `transact` y `commit` fallan
 * antes de llegar a la tabla o al catálogo.
 */
import type { CatalogRepository } from '../../catalog/repository.ts';
import { OverlayCatalog, OverlayEditorialStore } from '../../editorial/overlay.ts';
import { createEditorialService } from '../../editorial/service.ts';
import type { EditorialReader } from '../guide.ts';
import { readOnlyCatalog, readOnlyStore } from '../read-only.ts';

export interface Rehearsal {
  catalog: OverlayCatalog;
  store: OverlayEditorialStore;
  service: ReturnType<typeof createEditorialService>;
}

export function createRehearsal(
  target: { reader: EditorialReader; catalog: CatalogRepository },
  { now = () => new Date(), runId }: { now?: () => Date; runId: string },
): Rehearsal {
  const catalog = new OverlayCatalog(readOnlyCatalog(target.catalog));
  const store = new OverlayEditorialStore(readOnlyStore(target.reader), catalog);
  const prefix = runId.replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
  let sequence = 0;
  const service = createEditorialService({
    store,
    catalog,
    now,
    newId: () => `${prefix}${String((sequence += 1)).padStart(5, '0')}`,
  });
  return { catalog, store, service };
}

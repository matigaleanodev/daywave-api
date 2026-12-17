/**
 * Lleva la candidata del modelo al catálogo sin escribir fuera de SHADOW: primero el catálogo
 * (sin red); si no está, el resolvedor existente (MusicBrainz, ListenBrainz, Wikidata) guarda la
 * obra en un `OverlayCatalog` en memoria que nunca se persiste. Sin identidad no se completa por
 * suposición (D-7): la candidata se descarta con su motivo.
 */
import type { IdFactory } from '../../catalog/ids.ts';
import { titleKeyOf } from '../../catalog/ids.ts';
import type { Resolver } from '../../catalog/resolve.ts';
import { createCatalogService } from '../../catalog/service.ts';
import type { OverlayCatalog } from '../../editorial/overlay.ts';
import type { ModelPick, Resolution } from './types.ts';

export interface ResolveDeps {
  /** Catálogo del ensayo: lee el real, guarda en memoria. */
  catalog: OverlayCatalog;
  /** Ausente: solo se usa lo que ya está en el catálogo. */
  resolve?: Resolver;
  now?: () => Date;
  newId?: IdFactory;
}

const sameTitle = (a: string, b: string) => titleKeyOf(a) === titleKeyOf(b);

export async function resolvePick(pick: ModelPick, deps: ResolveDeps): Promise<Resolution> {
  const catalog = createCatalogService(deps.catalog, {
    ...(deps.now && { now: deps.now }),
    ...(deps.newId && { newId: deps.newId }),
  });
  // Un id del catálogo solo vale si su título coincide: el modelo puede confundir ids.
  if (pick.workId) {
    const work = await catalog.currentWork(pick.workId);
    if (work && sameTitle(work.title.value, pick.title)) {
      return { status: 'catalog', workId: work.id };
    }
  }
  const found = await catalog.findByTitleAndArtist(pick.title, pick.artist);
  if (found) return { status: 'catalog', workId: found.id };
  if (!deps.resolve) return { status: 'unresolved', reason: 'no está en el catálogo' };

  let resolution;
  try {
    resolution = await deps.resolve({ title: pick.title, artist: pick.artist });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'unresolved', reason: `las fuentes fallaron: ${message}` };
  }
  const failures = resolution.failures.map((f) => f.source);
  const saved = await catalog.save(resolution.draft, { failed: failures });
  if (saved.work.identity !== 'linked') {
    return { status: 'unresolved', reason: 'sin identidad en MusicBrainz' };
  }
  return { status: 'resolved', workId: saved.work.id, failures };
}

/** Mundo sintético para la selección: catálogo con referencias por título y artista, sin red. */
import { xrefKeys } from '../../../src/catalog/ids.ts';
import { InMemoryCatalogRepository } from '../../../src/catalog/in-memory-repository.ts';
import type { Artist, Work } from '../../../src/catalog/types.ts';
import { createRehearsal } from '../../../src/curator/selection/rehearsal.ts';
import type { SelectDeps } from '../../../src/curator/selection/select.ts';
import type { ModelPick } from '../../../src/curator/selection/types.ts';
import { InMemoryEditorialStore } from '../../../src/editorial/store.ts';
import { artist, BEFORE_LAUNCH, editorial } from '../../support/editorial.ts';

export const NOW = new Date('2027-01-05T12:00:00Z');

export function snapshotWithXrefs(works: Work[], artists?: Artist[]) {
  const all =
    artists ?? [...new Set(works.map((w) => w.artistIds[0] as string))].map((id) => artist(id));
  const xrefs: Record<string, string> = {};
  for (const a of all) xrefs[xrefKeys.artistName(a.name.value)] = a.id;
  for (const w of works) xrefs[xrefKeys.title(w.artistIds[0] as string, w.title.value)] = w.id;
  return { works, artists: all, xrefs };
}

/** Destino «real» en memoria (como la tabla) y un ensayo de solo lectura encima. */
export function selectionWorld(works: Work[], { now = NOW, setup = BEFORE_LAUNCH } = {}) {
  const clock = { now: setup };
  const catalog = new InMemoryCatalogRepository(
    snapshotWithXrefs(works),
    async (id) => (await store.get('WORKREF', id)) !== null,
  );
  const store: InMemoryEditorialStore = new InMemoryEditorialStore([], async (pk, id) => {
    const found = pk === 'WORK' ? await catalog.getWork(id) : null;
    return found && { pk, date: id, version: found.version, data: found };
  });
  const real = editorial(store, catalog, clock);
  const rehearse = () => {
    const rehearsal = createRehearsal(
      { reader: store, catalog },
      { runId: 'prueba', now: () => now },
    );
    const deps: SelectDeps = {
      assess: rehearsal.service.assessCandidate,
      catalog: rehearsal.catalog,
      now: () => now,
    };
    return { rehearsal, deps };
  };
  return { ...real, store, catalog, clock, rehearse };
}

export const pick = (n: number, extra: Partial<ModelPick> = {}): ModelPick => ({
  title: `Tema ${n}`,
  artist: extra.artist ?? `Artista art_${n}`,
  artistic: 'Un riff que se abre paso sin apuro.',
  uncertainty: [],
  knowsSong: true,
  exploration: false,
  ...extra,
});

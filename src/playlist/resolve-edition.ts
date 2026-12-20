/**
 * Resolución bajo demanda de una edición de la playlist (política de cero persistencia): arma la
 * consulta con el catálogo propio y el `LINK` propio de la grabación y la resuelve en el momento.
 * El ID devuelto vive solo en memoria durante la sincronización y nunca se guarda.
 */
import type { CatalogRepository } from '../catalog/repository.ts';
import { loadSong } from '../editorial/context.ts';
import { playbackQueryOf } from '../editorial/playback-query.ts';
import type { EditorialStore } from '../editorial/store.ts';
import type { Link } from '../editorial/types.ts';
import type { PlaybackResolver, Resolution, ResolveScope } from '../links/playback.ts';
import type { IsoDate } from '../shared/dates.ts';

/** Una edición elegible con su grabación propia: lo único que hace falta para resolverla. */
export interface PlaylistEdition {
  /** Fecha (ordinaria) o `fecha#id` (extraordinaria). */
  key: string;
  date: IsoDate;
  extraId?: string;
  workId: string;
  recordingId: string;
}

/** `unlinked`: la grabación no está en el catálogo o no tiene `LINK` propio. No se resuelve. */
export type EditionResolution = Resolution | { kind: 'unlinked' };

export type ResolveEdition = (
  edition: PlaylistEdition,
  scope?: ResolveScope,
) => Promise<EditionResolution>;

export const linkKey = (recordingId: string) => `spotify#${recordingId}`;

export function createEditionResolver({
  catalog,
  store,
  resolver,
}: {
  catalog: CatalogRepository;
  store: Pick<EditorialStore, 'get'>;
  resolver: PlaybackResolver;
}): ResolveEdition {
  return async ({ workId, recordingId }, scope) => {
    const work = await catalog.getWork(workId);
    const song = work && (await loadSong(catalog, work, recordingId));
    if (!song) return { kind: 'unlinked' };
    const link = await store.get('LINK', linkKey(recordingId));
    if (!link) return { kind: 'unlinked' };
    // Solo `tolerate` (dato propio): un `LINK` legado con `trackId`/`url` nunca se usa.
    const { tolerate } = (link.data ?? {}) as Pick<Link, 'tolerate'>;
    return resolver.resolve(playbackQueryOf(song, tolerate && { tolerate }), scope);
  };
}

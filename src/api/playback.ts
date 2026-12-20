/**
 * Reproducción bajo demanda para la API pública (política de cero persistencia de Spotify).
 *
 * Arma la consulta solo con datos propios (obra, grabación, artista y las objeciones aceptadas
 * del registro `LINK`) y la resuelve con la caché en memoria de la instancia. Del `LINK` solo se
 * lee `tolerate`: un `trackId` o `url` heredado nunca se usa ni se devuelve. No escribe nada.
 */
import type { CatalogRepository } from '../catalog/repository.ts';
import { loadSong } from '../editorial/context.ts';
import { playbackCacheKey, playbackQueryOf } from '../editorial/playback-query.ts';
import type { Link } from '../editorial/types.ts';
import { isToleratedReason, type Resolution } from '../links/playback.ts';
import type { CachedResolver } from '../links/resolution-cache.ts';

/** Identificadores propios de la edición visible (ordinaria o extraordinaria). */
export interface PlaybackTarget {
  workId?: string | undefined;
  recordingId?: string | undefined;
}

export interface PlaybackSource {
  /**
   * Resolución de la edición, o `null` si no hay datos propios para resolverla (ítem legado sin
   * grabación, obra o grabación inexistentes, sin `LINK` propio o sin credenciales).
   */
  resolve(target: PlaybackTarget): Promise<Resolution | null>;
}

/** Solo las objeciones aceptadas; cualquier otro campo del registro se descarta al leerlo. */
export function ownLinkOf(data: unknown): Pick<Link, 'tolerate'> | null {
  if (typeof data !== 'object' || data === null) return null;
  const tolerate = (data as { tolerate?: unknown }).tolerate;
  const accepted = Array.isArray(tolerate) ? tolerate.filter(isToleratedReason) : [];
  return accepted.length > 0 ? { tolerate: accepted } : {};
}

export function createPlaybackSource({
  catalog,
  readLink,
  resolver,
}: {
  catalog: CatalogRepository;
  /** Registro `LINK` propio de la grabación, ya reducido con `ownLinkOf`. */
  readLink: (recordingId: string) => Promise<Pick<Link, 'tolerate'> | null>;
  /** Resolvedor con credenciales cargadas al primer uso; `null` si no las hay. */
  resolver: () => Promise<CachedResolver | null>;
}): PlaybackSource {
  return {
    async resolve({ workId, recordingId }) {
      if (!workId || !recordingId) return null;
      const [work, link] = await Promise.all([catalog.getWork(workId), readLink(recordingId)]);
      if (!work || !link) return null;
      const song = await loadSong(catalog, work, recordingId);
      if (!song) return null;
      const cached = await resolver();
      if (!cached) return null;
      return cached.resolve(playbackCacheKey(recordingId, link), playbackQueryOf(song, link));
    },
  };
}

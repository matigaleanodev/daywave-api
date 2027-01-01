/**
 * Tapa del disco de una edición visible, por MusicBrainz: el `release group` que eligió la regla de
 * álbum y año del catálogo para la grabación de la edición. La imagen la sirve Cover Art Archive;
 * acá solo se decide qué disco es. No hay nada de Spotify ni se escribe nada.
 */
import type { CatalogRepository } from '../catalog/repository.ts';
import type { PlaybackTarget } from './playback.ts';

const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface CoverArtTarget extends PlaybackTarget {
  /** Álbum que muestra la edición: la tapa solo vale si es la de ese disco. */
  album: string;
}

export interface CoverArtSource {
  /** MBID del `release group`, o `null` si la edición no tiene un disco propio confirmado. */
  releaseGroupOf(target: CoverArtTarget): Promise<string | null>;
}

/** Comparación tolerante a mayúsculas, acentos, espacios y puntuación. */
export const albumKey = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');

export function createCoverArtSource({
  catalog,
}: {
  catalog: Pick<CatalogRepository, 'getWork'>;
}): CoverArtSource {
  return {
    async releaseGroupOf({ workId, recordingId, album }) {
      if (!workId || !recordingId) return null;
      const work = await catalog.getWork(workId);
      const observed = work?.recordings.find((recording) => recording.id === recordingId)?.observed;
      const mbid = observed?.releaseGroupMbid?.toLowerCase();
      if (!mbid || !MBID.test(mbid) || observed?.album === undefined) return null;
      // El álbum de la edición puede estar corregido a mano: una tapa de otro disco no se muestra.
      const expected = albumKey(album);
      return expected !== '' && albumKey(observed.album) === expected ? mbid : null;
    },
  };
}

import type { IsoDate } from '../shared/dates.ts';

/**
 * Lo que la sincronización necesita de una edición extraordinaria: su identidad (`fecha#id`), el
 * instante absoluto desde el que es pública y el enlace de reproducción vigente. Los datos
 * musicales y editoriales quedan en el dominio; la playlist no los lee.
 */
export interface PlaylistExtra {
  /** Fecha de la edición (primera parte de la identidad `fecha#id`). */
  date: IsoDate;
  id: string;
  /** Instante de publicación, ISO 8601 con zona. */
  publishAt: string;
  /** ID de Spotify vigente; vacío si todavía no tiene enlace. */
  spotifyTrackId: string;
}

/**
 * Fuente de solo lectura. Devuelve únicamente extraordinarias aprobadas y no retiradas, también
 * las futuras: el corte (D+1 12:00 UTC y `publishAt` cumplido) lo aplica la sincronización.
 */
export interface ExtraPlaylistSource {
  listForPlaylist(): Promise<PlaylistExtra[]>;
}

/** Clave de una extraordinaria en el estado y en los reportes; no colisiona con la fecha sola. */
export const extraKey = (date: IsoDate, id: string) => `${date}#${id}`;

/** Lo mínimo que la playlist lee de una extraordinaria guardada (`ExtraEdition` del dominio). */
export interface StoredExtraForPlaylist {
  id: string;
  editionDate: IsoDate;
  publishAt: string;
  spotifyTrackId: string;
}

/**
 * Adapta el lector del dominio: toda extraordinaria guardada ya está aprobada y completa, así que
 * se devuelven todas (también las futuras) y el corte lo decide la sincronización. Solo se copian
 * identidad, instante y enlace: ni motivo, ni actor, ni datos musicales.
 */
export function createExtraPlaylistSource(reader: {
  listExtras(): Promise<readonly StoredExtraForPlaylist[]>;
}): ExtraPlaylistSource {
  return {
    async listForPlaylist() {
      return (await reader.listExtras()).map((extra) => ({
        date: extra.editionDate,
        id: extra.id,
        publishAt: extra.publishAt,
        spotifyTrackId: extra.spotifyTrackId,
      }));
    },
  };
}

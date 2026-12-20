import type { IsoDate } from '../shared/dates.ts';

/**
 * Lo que la sincronización necesita de una edición extraordinaria: su identidad (`fecha#id`), el
 * instante absoluto desde el que es pública y la grabación propia que se resuelve bajo demanda.
 * Nada de Spotify: el ID de la pista se obtiene al ejecutar y se descarta.
 */
export interface PlaylistExtra {
  /** Fecha de la edición (primera parte de la identidad `fecha#id`). */
  date: IsoDate;
  id: string;
  /** Instante de publicación, ISO 8601 con zona. */
  publishAt: string;
  /** Obra y grabación del catálogo propio; sin ellas la edición no se puede resolver. */
  workId?: string;
  recordingId?: string;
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

/**
 * Lo mínimo que la playlist lee de una extraordinaria guardada (`ExtraEdition` del dominio). Un
 * registro legado puede traer además campos de Spotify: no se leen.
 */
export interface StoredExtraForPlaylist {
  id: string;
  editionDate: IsoDate;
  publishAt: string;
  workId?: string;
  recordingId?: string;
}

/**
 * Adapta el lector del dominio: toda extraordinaria guardada ya está aprobada y completa, así que
 * se devuelven todas (también las futuras) y el corte lo decide la sincronización. Solo se copian
 * identidad, instante y grabación propia: ni motivo, ni actor, ni datos de Spotify.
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
        ...(extra.workId && { workId: extra.workId }),
        ...(extra.recordingId && { recordingId: extra.recordingId }),
      }));
    },
  };
}

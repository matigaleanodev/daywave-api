import type { IsoDate } from '../shared/dates.ts';

export interface DailyTrackRequired {
  /** Fecha editorial UTC; identifica de forma única a la canción. */
  date: IsoDate;
  title: string;
  artist: string;
  album: string;
  releaseYear: number;
  selectionCriterion: string;
  /** Instante de creación, ISO 8601 en UTC. */
  createdAt: string;
}

/**
 * Política de cero persistencia: una canción no guarda nada de Spotify (ni ID, ni URL, ni
 * portada, ni artista del proveedor). La reproducción se resuelve bajo demanda.
 */
export interface DailyTrackOptional {
  /**
   * Texto editorial. Opcional en el contrato HTTP por compatibilidad, pero una canción sin
   * descripción válida no está preparada (ver `completeness.ts`).
   */
  description?: string;
  /** Nota editorial en inglés, escrita a mano. */
  descriptionEn?: string;
  /** Proyección del modelo editorial: obra y grabación propias. */
  workId?: string;
  recordingId?: string;
}

export type DailyTrack = DailyTrackRequired & DailyTrackOptional;

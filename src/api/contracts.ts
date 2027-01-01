import type { DailyTrack } from '../tracks/types.ts';
import type { PublicExtra } from './extras.ts';

export type { PublicExtra } from './extras.ts';

export type ApiErrorCode =
  | 'INVALID_DATE'
  | 'INVALID_QUERY_PARAMETER'
  | 'TRACK_NOT_FOUND'
  | 'INVALID_EXTRA_ID'
  | 'EXTRA_NOT_FOUND'
  | 'ROUTE_NOT_FOUND'
  | 'PLAYBACK_UNAVAILABLE'
  | 'COVER_ART_NOT_FOUND'
  | 'COVER_ART_UNAVAILABLE'
  | 'INTERNAL_ERROR';

/** Cuerpo de toda respuesta de error. `requestId` permite correlacionar con CloudWatch. */
export interface ErrorResponse {
  error: {
    code: ApiErrorCode;
    message: string;
    requestId?: string;
  };
}

/**
 * Campos públicos de una canción: solo datos editoriales propios. Nada de Spotify (ni ID, ni URL,
 * ni portada), aunque un ítem heredado todavía los tenga en la tabla.
 */
export type PublicTrack = Pick<
  DailyTrack,
  | 'date'
  | 'title'
  | 'artist'
  | 'album'
  | 'releaseYear'
  | 'selectionCriterion'
  | 'createdAt'
  | 'description'
  | 'descriptionEn'
>;

/** Lista blanca: cualquier otro campo del ítem (heredado o interno) se descarta. */
export function toPublicTrack(track: DailyTrack): PublicTrack {
  return {
    date: track.date,
    title: track.title,
    artist: track.artist,
    album: track.album,
    releaseYear: track.releaseYear,
    selectionCriterion: track.selectionCriterion,
    createdAt: track.createdAt,
    description: track.description,
    ...(track.descriptionEn !== undefined && { descriptionEn: track.descriptionEn }),
  };
}

/** GET /api/tracks/today */
export interface TrackResponse {
  data: PublicTrack;
}

/** GET /api/tracks/:date */
export type TrackDetailResponse = TrackResponse;

/** GET /api/tracks */
export interface TrackListResponse {
  data: PublicTrack[];
  pagination: {
    limit: number;
    /** Valor opaco para pedir la página siguiente; null si no hay más. */
    nextCursor: string | null;
  };
}

/** GET /api/extras/:date/:id */
export interface ExtraResponse {
  data: PublicExtra;
}

/** GET /api/extras: extraordinarias ya publicadas, de la más reciente a la más antigua. */
export interface ExtraListResponse {
  data: PublicExtra[];
  pagination: {
    limit: number;
    /** Valor opaco para pedir la página siguiente; null si no hay más. */
    nextCursor: string | null;
  };
}

/**
 * GET /api/tracks/:date/spotify y GET /api/extras/:date/:id/spotify. Se resuelve en el momento y
 * nunca se guarda; la respuesta lleva `Cache-Control: no-store`.
 */
export interface PlaybackResponse {
  data: {
    spotifyTrackId: string;
    spotifyUrl: string;
  };
}

/**
 * GET /api/tracks/:date/cover-art y GET /api/extras/:date/:id/cover-art. El `release group` de
 * MusicBrainz del disco de la edición; la imagen está en
 * `https://coverartarchive.org/release-group/{releaseGroupMbid}/front`.
 */
export interface CoverArtResponse {
  data: {
    releaseGroupMbid: string;
  };
}

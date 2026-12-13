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
  | 'INTERNAL_ERROR';

/** Cuerpo de toda respuesta de error. `requestId` permite correlacionar con CloudWatch. */
export interface ErrorResponse {
  error: {
    code: ApiErrorCode;
    message: string;
    requestId?: string;
  };
}

/** Campos públicos de una canción. */
export type PublicTrack = Pick<
  DailyTrack,
  | 'date'
  | 'title'
  | 'artist'
  | 'album'
  | 'releaseYear'
  | 'spotifyTrackId'
  | 'spotifyUrl'
  | 'selectionCriterion'
  | 'createdAt'
  | 'coverUrl'
  | 'description'
  | 'descriptionEn'
>;

export function toPublicTrack(track: DailyTrack): PublicTrack {
  return {
    date: track.date,
    title: track.title,
    artist: track.artist,
    album: track.album,
    releaseYear: track.releaseYear,
    spotifyTrackId: track.spotifyTrackId,
    spotifyUrl: track.spotifyUrl,
    selectionCriterion: track.selectionCriterion,
    createdAt: track.createdAt,
    coverUrl: track.coverUrl,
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

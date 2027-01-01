import type { ApiErrorCode } from './contracts.ts';

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly statusCode: number;

  constructor(code: ApiErrorCode, statusCode: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const invalidDate = () =>
  new ApiError('INVALID_DATE', 400, 'date must be a valid calendar date in YYYY-MM-DD format');

export const invalidQueryParameter = (parameter: string, message: string) =>
  new ApiError('INVALID_QUERY_PARAMETER', 400, `${parameter}: ${message}`);

export const trackNotFound = (date: string) =>
  new ApiError('TRACK_NOT_FOUND', 404, `No track published for ${date}`);

export const invalidExtraId = () =>
  new ApiError('INVALID_EXTRA_ID', 400, 'id must be a valid extra edition identifier');

export const extraNotFound = (date: string, id: string) =>
  new ApiError('EXTRA_NOT_FOUND', 404, `No extra edition published for ${date}/${id}`);

export const routeNotFound = () => new ApiError('ROUTE_NOT_FOUND', 404, 'Route does not exist');

/** Mensaje genérico: nunca el motivo ni el detalle del proveedor. */
export const playbackUnavailable = () =>
  new ApiError('PLAYBACK_UNAVAILABLE', 503, 'Playback is temporarily unavailable');

export const coverArtNotFound = () =>
  new ApiError('COVER_ART_NOT_FOUND', 404, 'No album cover is known for this edition');

export const coverArtUnavailable = () =>
  new ApiError('COVER_ART_UNAVAILABLE', 503, 'Album cover is temporarily unavailable');

export interface SpotifyArtistRef {
  id: string;
  name: string;
}

export type ReleaseDatePrecision = 'year' | 'month' | 'day';

export interface SpotifyTrack {
  id: string;
  title: string;
  /** Artista principal (el primero que informa Spotify). */
  artist: string;
  artistId: string;
  artists: SpotifyArtistRef[];
  album: string;
  albumType?: string;
  releaseYear: number;
  /** Tal como lo informa Spotify: `YYYY`, `YYYY-MM` o `YYYY-MM-DD` según la precisión. */
  releaseDate: string;
  releaseDatePrecision: ReleaseDatePrecision;
  url: string;
  coverUrl?: string;
}

export { SpotifyAuthError, SpotifyMetadataError } from './errors.ts';

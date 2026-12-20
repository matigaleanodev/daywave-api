import type { ReleaseDatePrecision, SpotifyArtistRef, SpotifyTrack } from './index.ts';

export const SPOTIFY_API_URL = 'https://api.spotify.com/v1';
export const SPOTIFY_ID_PATTERN = /^[A-Za-z0-9]{22}$/;

const RELEASE_DATE_PATTERN = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

function parseArtists(value: unknown): SpotifyArtistRef[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((artist) => {
    if (!isRecord(artist)) return [];
    const id = nonEmptyString(artist.id);
    const name = nonEmptyString(artist.name);
    return id !== undefined && SPOTIFY_ID_PATTERN.test(id) && name !== undefined
      ? [{ id, name }]
      : [];
  });
}

/**
 * Convierte un objeto track de Spotify en `SpotifyTrack`. Devuelve null si falta algo de lo
 * obligatorio: no se completa con suposiciones. La portada es opcional.
 * Los campos que Development Mode ya no entrega (popularity, available_markets) no se usan.
 */
export function parseSpotifyTrack(raw: unknown): SpotifyTrack | null {
  if (!isRecord(raw) || (raw.type !== undefined && raw.type !== 'track')) return null;
  const id = nonEmptyString(raw.id);
  const title = nonEmptyString(raw.name);
  const artists = parseArtists(raw.artists);
  const album = isRecord(raw.album) ? raw.album : undefined;
  const albumName = nonEmptyString(album?.name);
  const releaseDate = nonEmptyString(album?.release_date);
  const match = releaseDate === undefined ? null : RELEASE_DATE_PATTERN.exec(releaseDate);
  const primary = artists[0];

  if (
    id === undefined ||
    !SPOTIFY_ID_PATTERN.test(id) ||
    title === undefined ||
    primary === undefined ||
    albumName === undefined ||
    releaseDate === undefined ||
    match === null
  ) {
    return null;
  }

  const precision: ReleaseDatePrecision =
    match[3] !== undefined ? 'day' : match[2] !== undefined ? 'month' : 'year';
  const track: SpotifyTrack = {
    id,
    title,
    artist: primary.name,
    artistId: primary.id,
    artists,
    album: albumName,
    releaseYear: Number(match[1]),
    releaseDate,
    releaseDatePrecision: precision,
    url: `https://open.spotify.com/track/${id}`,
  };
  const albumType = nonEmptyString(album?.album_type);
  if (albumType !== undefined) track.albumType = albumType;

  // Spotify ordena las imágenes de mayor a menor: la primera https es la portada principal.
  const images = Array.isArray(album?.images) ? album.images : [];
  for (const image of images) {
    const url = isRecord(image) ? nonEmptyString(image.url) : undefined;
    if (url?.startsWith('https://')) {
      track.coverUrl = url;
      break;
    }
  }
  return track;
}

/** Pruebas de ausencia de datos de Spotify (política de cero persistencia). Fixtures sintéticos. */
import { expect } from 'vitest';

/** ID sintético con la forma de un ID de pista de Spotify (22 caracteres). */
export const fakeSpotifyId = (n: number) => `${'x'.repeat(21)}${n}`;
export const fakeSpotifyUrl = (n: number) => `https://open.spotify.com/track/${fakeSpotifyId(n)}`;
export const fakeSpotifyUri = (n: number) => `spotify:track:${fakeSpotifyId(n)}`;

const FORBIDDEN_KEYS = [
  'spotifyTrackId',
  'spotifyUrl',
  'spotifyUri',
  'spotifyArtistId',
  'coverUrl',
  'trackId',
];

/** Falla si el valor (serializado) contiene campos o valores de Spotify. */
export function expectNoSpotify(value: unknown, ...ids: string[]) {
  const text = JSON.stringify(value) ?? '';
  expect(text).not.toMatch(/open\.spotify\.com|spotify:|i\.scdn\.co/i);
  for (const key of FORBIDDEN_KEYS) expect(text).not.toContain(`"${key}"`);
  for (const id of ids) expect(text).not.toContain(id);
  expect(text).not.toMatch(/x{21}\d/);
}

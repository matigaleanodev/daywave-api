import { describe, expect, it } from 'vitest';
import { parseSpotifyTrack } from '../../src/spotify/client.ts';

const TRACK_ID = 'SyntheticTrackId000001';
const ARTIST_ID = 'SyntheticArtist0000001';

const rawTrack = (overrides: Record<string, unknown> = {}) => ({
  id: TRACK_ID,
  type: 'track',
  name: 'Blue Monday',
  artists: [{ id: ARTIST_ID, name: 'New Order' }],
  album: {
    name: 'Power, Corruption & Lies',
    album_type: 'album',
    release_date: '1983-05-02',
    images: [
      { url: 'http://insecure.example/a.jpg' },
      { url: 'https://i.scdn.co/image/large' },
      { url: 'https://i.scdn.co/image/small' },
    ],
  },
  ...overrides,
});

describe('parseSpotifyTrack', () => {
  it('extrae título, artista principal, álbum, año, enlace y portada https', () => {
    expect(parseSpotifyTrack(rawTrack())).toEqual({
      id: TRACK_ID,
      title: 'Blue Monday',
      artist: 'New Order',
      artistId: ARTIST_ID,
      artists: [{ id: ARTIST_ID, name: 'New Order' }],
      album: 'Power, Corruption & Lies',
      albumType: 'album',
      releaseYear: 1983,
      releaseDate: '1983-05-02',
      releaseDatePrecision: 'day',
      url: `https://open.spotify.com/track/${TRACK_ID}`,
      coverUrl: 'https://i.scdn.co/image/large',
    });
  });

  it('una portada ausente no invalida la canción', () => {
    const track = parseSpotifyTrack(rawTrack({ album: { name: 'A', release_date: '1990' } }));
    expect(track).not.toBeNull();
    expect(track).not.toHaveProperty('coverUrl');
    expect(track).toMatchObject({ releaseYear: 1990, releaseDatePrecision: 'year' });
  });

  it.each([
    ['2001-07', 'month'],
    ['2001-07-09', 'day'],
  ])('la precisión de %s es %s', (date, precision) => {
    const track = parseSpotifyTrack(rawTrack({ album: { name: 'A', release_date: date } }));
    expect(track?.releaseDatePrecision).toBe(precision);
  });

  it.each([
    ['sin ID', { id: undefined }],
    ['ID inválido', { id: 'corto' }],
    ['sin título', { name: ' ' }],
    ['sin artistas', { artists: [] }],
    ['artista sin ID válido', { artists: [{ id: 'x', name: 'Alguien' }] }],
    ['sin álbum', { album: undefined }],
    ['álbum sin nombre', { album: { release_date: '1990' } }],
    ['sin fecha de lanzamiento', { album: { name: 'A' } }],
    ['fecha de lanzamiento inválida', { album: { name: 'A', release_date: 'ayer' } }],
    ['no es una canción (episodio)', { type: 'episode' }],
  ])('metadatos incompletos: %s → null', (_name, overrides) => {
    expect(parseSpotifyTrack(rawTrack(overrides))).toBeNull();
  });

  it('no es un objeto → null', () => {
    expect(parseSpotifyTrack(null)).toBeNull();
    expect(parseSpotifyTrack('x')).toBeNull();
  });
});

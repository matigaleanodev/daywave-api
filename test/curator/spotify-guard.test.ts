import { describe, expect, it } from 'vitest';
import { assertSpotifyFree, SpotifyLeakError } from '../../src/curator/spotify-guard.ts';

describe('assertSpotifyFree', () => {
  it('accepts catalog data without Spotify', () => {
    expect(() =>
      assertSpotifyFree({ title: 'Under the Bridge', year: 1992, sources: ['musicbrainz'] }),
    ).not.toThrow();
  });

  it.each([
    [{ spotifyTrackId: 'abc' }, '$.spotifyTrackId'],
    [{ link: { trackId: 'abc' } }, '$.link.trackId'],
    [{ notes: ['see https://open.spotify.com/track/x'] }, '$.notes[0]'],
    [{ uri: 'spotify:track:4Z8W4fKeB5YxbusRsdQVPb' }, '$.uri'],
    [{ cover: 'https://i.scdn.co/image/ab67' }, '$.cover'],
    [{ popularity: 80 }, '$.popularity'],
  ])('rejects %j', (value, path) => {
    expect(() => assertSpotifyFree(value)).toThrow(SpotifyLeakError);
    try {
      assertSpotifyFree(value);
    } catch (error) {
      expect((error as SpotifyLeakError).path).toBe(path);
    }
  });
});

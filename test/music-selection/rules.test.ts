import { describe, expect, it } from 'vitest';
import { buildHistory, findViolation } from '../../src/music-selection/rules.ts';
import { preparedTrack, spotifyId, spotifyTrack } from '../support/music.ts';

const ARTIST_ID = 'artist00000000000000AA';

const stored = (date: string, n: number, overrides = {}) =>
  preparedTrack(date, n, { artist: 'Radiohead', ...overrides });

const candidate = (n: number, overrides = {}) =>
  spotifyTrack(spotifyId(n), {
    title: `Other ${n}`,
    artist: 'Radiohead',
    artistId: ARTIST_ID,
    ...overrides,
  });

describe('findViolation', () => {
  const history = buildHistory([stored('2027-03-01', 1, { title: 'Creep' })]);

  it('rechaza una canción ya elegida por título y artista, sin IDs de Spotify', () => {
    expect(findViolation(candidate(1, { title: 'Creep' }), '2027-08-01', history)).toBe(
      'duplicate-recording',
    );
    expect(Object.keys(history)).toEqual(['recordings', 'artists']);
  });

  it('rechaza la misma grabación con otro ID de Spotify (título + artista)', () => {
    const rerelease = candidate(99, { title: 'Creep - Remastered 2009' });
    expect(findViolation(rerelease, '2027-08-01', history)).toBe('duplicate-recording');
  });

  it('rechaza el mismo artista a menos de 60 días, hacia adelante y hacia atrás', () => {
    expect(findViolation(candidate(2), '2027-03-30', history)).toBe('artist-cooldown');
    expect(findViolation(candidate(2), '2027-01-20', history)).toBe('artist-cooldown');
  });

  it('permite exactamente a los 60 días y bloquea a los 59', () => {
    // 2027-03-01 + 60 días = 2027-04-30: el límite es estricto (< 60).
    expect(findViolation(candidate(2), '2027-04-30', history)).toBeNull();
    expect(findViolation(candidate(2), '2027-04-29', history)).toBe('artist-cooldown');
  });

  it('detecta el mismo artista por nombre aunque el ID difiera o falte', () => {
    const noId = buildHistory([preparedTrack('2027-03-01', 5, { artist: 'The Radiohead' })]);
    const byName = candidate(6, { artistId: 'other0000000000000000B', artist: 'Radiohead' });
    expect(findViolation(byName, '2027-03-10', noId)).toBe('artist-cooldown');
  });

  it('la rotación compara solo el nombre normalizado: un ID de artista igual no cuenta', () => {
    const byId = candidate(7, { artist: 'Thom Yorke' });
    expect(findViolation(byId, '2027-03-10', history)).toBeNull();
  });

  it('acepta un artista distinto', () => {
    const other = candidate(8, { artist: 'Björk', artistId: 'bjork000000000000000AA' });
    expect(findViolation(other, '2027-03-02', history)).toBeNull();
  });
});

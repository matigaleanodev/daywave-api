import { describe, expect, it } from 'vitest';
import { findIncompleteFields } from '../../src/tracks/completeness.ts';
import { preparedTrack } from '../support/music.ts';
import { expectNoSpotify } from '../support/spotify-free.ts';

describe('findIncompleteFields', () => {
  it('una canción sin datos de Spotify está completa (cero persistencia)', () => {
    const track = preparedTrack('2027-01-01', 1);
    expectNoSpotify(track);
    expect(findIncompleteFields(track)).toEqual([]);
  });

  it('sigue exigiendo los datos editoriales propios', () => {
    const track = { ...preparedTrack('2027-01-01', 1), album: ' ', description: undefined };
    expect(findIncompleteFields(track)).toEqual(['album', 'description']);
  });
});

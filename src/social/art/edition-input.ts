import type { SocialEdition } from '../types.ts';
import type { SocialArtInput, SocialCover } from './types.ts';

/** Entrada del arte a partir de la edición que arma la distribución. */
export function socialArtInputOf(edition: SocialEdition, cover?: SocialCover): SocialArtInput {
  const song = {
    title: edition.title,
    artist: edition.artist,
    album: edition.album,
    releaseYear: edition.releaseYear,
  };
  if (edition.kind === 'prelaunch') {
    if (!edition.prelaunch) throw new Error('A prelaunch test needs the format it previews');
    const kind =
      edition.prelaunch.format === 'extra' ? 'prelaunch-extra-test' : 'prelaunch-daily-test';
    return { kind, ...song };
  }
  return { kind: edition.kind, date: edition.editionDate, ...song, ...(cover && { cover }) };
}

/**
 * Consulta de reproducción de una grabación, armada solo con datos propios del catálogo y del
 * registro `LINK` (identificación propia). Nunca lleva datos de Spotify.
 */
import type { PlaybackQuery } from '../links/playback.ts';
import { isToleratedReason } from '../links/playback.ts';
import type { Song } from './context.ts';
import type { Link } from './types.ts';

export function playbackQueryOf(
  { work, recording, artist }: Song,
  link?: Pick<Link, 'tolerate'> | undefined,
): PlaybackQuery {
  const tolerate = (link?.tolerate ?? []).filter(isToleratedReason);
  const credit = recording.credit;
  const artistName = artist?.name.value ?? credit;
  return {
    title: work.title.value,
    artist: artistName,
    altArtists: [...new Set([credit, work.credit.value].filter((name) => name !== artistName))],
    altTitles: recording.title === work.title.value ? [] : [recording.title],
    album: recording.album?.value,
    isrcs: recording.isrcs,
    durationMs: recording.durationMs,
    ...(tolerate.length > 0 && { tolerate }),
  };
}

/** Clave de la caché de la API: propia y sin datos del proveedor. */
export const playbackCacheKey = (recordingId: string, link?: Pick<Link, 'tolerate'>) =>
  `${recordingId}|${[...(link?.tolerate ?? [])].sort().join(',')}`;

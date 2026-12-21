import type { IsoDate } from '../shared/dates.ts';
import { artistIdentity } from '../tracks/artist-key.ts';
import type { TrackConflict } from '../tracks/repository.ts';
import type { DailyTrack } from '../tracks/types.ts';
import { recordingKeyOf } from './recording-key.ts';

/** Días mínimos entre dos canciones del mismo artista principal (antes y después). */
export const DEFAULT_ARTIST_COOLDOWN_DAYS = 60;

/**
 * Lo mínimo que las reglas necesitan de una canción: sirve para candidatas y guardadas. Solo datos
 * propios (título y artista): nada de Spotify se guarda ni se compara (cero persistencia).
 */
export interface TrackIdentity {
  title: string;
  artist: string;
}

export const identityOf = (track: Pick<DailyTrack, 'title' | 'artist'>): TrackIdentity => ({
  title: track.title,
  artist: track.artist,
});

export type RuleViolation = TrackConflict;

interface ArtistEntry {
  date: IsoDate;
  artistKey: string;
}

export interface HistoryIndex {
  /** Título base + artista normalizados: la misma canción no se repite. */
  recordings: Set<string>;
  artists: ArtistEntry[];
}

const DAY_MS = 86_400_000;
const daysBetween = (a: IsoDate, b: IsoDate) =>
  Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS;

/** Índice de todo lo ya preparado o publicado, pasado y futuro. */
export function buildHistory(
  tracks: readonly Pick<DailyTrack, 'date' | 'title' | 'artist'>[],
): HistoryIndex {
  return {
    recordings: new Set(tracks.map((track) => recordingKeyOf(track.title, track.artist))),
    artists: tracks.map((track) => ({
      date: track.date,
      artistKey: artistIdentity(track.artist),
    })),
  };
}

/**
 * Reglas de no repetición para la canción candidata de `date`:
 * - nunca una canción ya elegida (título base + artista normalizados);
 * - nunca el mismo artista principal (nombre normalizado) a menos de `cooldownDays` de otra
 *   fecha, hacia atrás o hacia adelante.
 */
export function findViolation(
  candidate: TrackIdentity,
  date: IsoDate,
  history: HistoryIndex,
  cooldownDays: number = DEFAULT_ARTIST_COOLDOWN_DAYS,
): RuleViolation | null {
  if (history.recordings.has(recordingKeyOf(candidate.title, candidate.artist))) {
    return 'duplicate-recording';
  }
  const artistKey = artistIdentity(candidate.artist);
  const sameArtist = history.artists.some(
    (entry) => entry.artistKey === artistKey && daysBetween(entry.date, date) < cooldownDays,
  );
  return sameArtist ? 'artist-cooldown' : null;
}

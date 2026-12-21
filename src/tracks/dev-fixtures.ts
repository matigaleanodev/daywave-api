import { addDays, getEditorialDate } from '../shared/dates.ts';
import type { DailyTrack } from './types.ts';

/**
 * Canciones ficticias para desarrollo local, sin datos de Spotify (cero persistencia).
 * Las fechas son relativas a `now` para que `/api/tracks/today` tenga datos.
 */
export function buildDevFixtures(now: Date, days = 5): DailyTrack[] {
  const today = getEditorialDate(now);
  return Array.from({ length: days }, (_, index) => {
    const number = index + 1;
    return {
      date: addDays(today, -index),
      title: `Fixture Track ${number}`,
      artist: 'Fixture Artist',
      album: `Fixture Album ${number}`,
      releaseYear: 2000 + number,
      selectionCriterion: 'development-fixture',
      // La API solo publica canciones completas: la descripción es obligatoria.
      description: `Descripción ficticia ${number} para desarrollo local, sin relación con ninguna canción real.`,
      descriptionEn: `Fictional note ${number} for local development. It describes a sample only.`,
      createdAt: now.toISOString(),
    };
  });
}

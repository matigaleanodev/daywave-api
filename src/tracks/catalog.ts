import { composeXPost, xEditionUrl } from '../x-posts/post-text.ts';
import { addDays, getEditorialDate, type IsoDate } from '../shared/dates.ts';
import { findDescriptionIssues } from './description.ts';
import { findIncompleteFields } from './completeness.ts';
import { PUBLICATION_START_DATE } from './publication.ts';
import type { TrackRepository } from './repository.ts';

/** Fechas próximas que revisa `catalog.ts status` (solo lectura). */
export const CATALOG_WINDOW_DAYS = 30;

/**
 * Ventana móvil de fechas próximas que informa el estado del catálogo. Arranca en la fecha UTC
 * de ayer porque la zona más atrasada (UTC-12) todavía vive "ayer"; la más adelantada (UTC+14)
 * ya vive "mañana". Nunca empieza antes del lanzamiento.
 */
export function getCatalogWindow(
  now: Date,
  windowDays = CATALOG_WINDOW_DAYS,
  start: IsoDate = PUBLICATION_START_DATE,
): IsoDate[] {
  const yesterday = addDays(getEditorialDate(now), -1);
  const first = yesterday > start ? yesterday : start;
  return Array.from({ length: windowDays }, (_, index) => addDays(first, index));
}

type CatalogXPostIssue =
  | {
      date: IsoDate;
      reason:
        | 'MISSING_ENGLISH_NOTE'
        | 'INVALID_ENGLISH_NOTE'
        | 'INCOMPLETE_TRACK'
        | 'EMOJI_NOT_ALLOWED'
        | 'ADDITIONAL_URL';
    }
  | { date: IsoDate; reason: 'TOO_LONG'; weight: number };

export interface CatalogStatus {
  xPostIssues: CatalogXPostIssue[];
  from: IsoDate;
  to: IsoDate;
  /** Con todos los metadatos y una descripción válida: lista para publicar. */
  prepared: IsoDate[];
  /** Existen pero están incompletas (por ejemplo sin descripción). No se pisan ni se publican. */
  incomplete: IsoDate[];
  /** No tienen ninguna canción. */
  missing: IsoDate[];
}

/** Solo lee (GetItem por fecha): no necesita permisos de escritura ni de Query. */
export async function getCatalogStatus(
  repository: Pick<TrackRepository, 'getByDate'>,
  window: readonly IsoDate[],
): Promise<CatalogStatus> {
  const found = await Promise.all(window.map((date) => repository.getByDate(date)));
  const prepared: IsoDate[] = [];
  const incomplete: IsoDate[] = [];
  const missing: IsoDate[] = [];
  const xPostIssues: CatalogXPostIssue[] = [];
  window.forEach((date, index) => {
    const track = found[index];
    if (!track) {
      missing.push(date);
    } else if (findIncompleteFields(track).length > 0) {
      incomplete.push(date);
    } else {
      prepared.push(date);
      if (track.descriptionEn === undefined || track.descriptionEn === '') {
        xPostIssues.push({ date, reason: 'MISSING_ENGLISH_NOTE' });
      } else if (findDescriptionIssues(track.descriptionEn).length > 0) {
        xPostIssues.push({ date, reason: 'INVALID_ENGLISH_NOTE' });
      } else {
        const post = composeXPost({ ...track, note: track.descriptionEn }, xEditionUrl(date));
        if (!post.ok) {
          xPostIssues.push(
            post.reason === 'TOO_LONG'
              ? { date, reason: post.reason, weight: post.weight }
              : { date, reason: post.reason },
          );
        }
      }
    }
  });
  return {
    from: window[0] ?? '',
    to: window.at(-1) ?? '',
    prepared,
    incomplete,
    missing,
    xPostIssues,
  };
}

/**
 * Qué ediciones toca distribuir ahora. Una publicación en redes la ve todo el mundo a la vez, así
 * que la ordinaria D sale recién cuando D empezó en todas las zonas (D a las 12:00 UTC, como X) y
 * la extraordinaria desde su `publishAt`, que ya es un instante global. Ambas hasta que su fecha
 * terminó en todas las zonas (el corte de la playlist, D+1 a las 12:00 UTC); después no se publican.
 * Nunca se lee una ordinaria cuya fecha no empezó en todas las zonas.
 */
import {
  extraKey,
  extraPlaylistCutoff,
  isExtraVisible,
  type ExtraEdition,
} from '../editorial/extra.ts';
import type { ExtraReader } from '../editorial/extra-reader.ts';
import { folioOf } from '../editorial/x-note.ts';
import { addDays, getEditorialDate, type IsoDate } from '../shared/dates.ts';
import { findIncompleteFields } from '../tracks/completeness.ts';
import { findDescriptionIssues } from '../tracks/description.ts';
import { isPublishedDate, PUBLICATION_START_DATE } from '../tracks/publication.ts';
import type { TrackRepository } from '../tracks/repository.ts';
import type { DailyTrack } from '../tracks/types.ts';
import type { SocialEdition } from './types.ts';

export const SITE_ORIGIN = 'https://daywave.club';
/** Dominio anterior: redirige al actual y aparece en publicaciones hechas antes del cambio. */
export const LEGACY_SITE_ORIGIN = 'https://daywave.matiasgaleano.dev';

/** El mismo enlace con el dominio anterior, para reconocer publicaciones previas al cambio. */
export function legacyPermalink(permalink: string): string | undefined {
  return permalink.startsWith(`${SITE_ORIGIN}/`) || permalink === SITE_ORIGIN
    ? LEGACY_SITE_ORIGIN + permalink.slice(SITE_ORIGIN.length)
    : undefined;
}

export function editionPermalink(key: string): string {
  const [date, id] = key.split('#');
  return id ? `${SITE_ORIGIN}/en/extras/${date}/${id}` : `${SITE_ORIGIN}/en/tracks/${date}`;
}

export type DueEdition =
  { ok: true; key: string; edition: SocialEdition } | { ok: false; key: string; reason: string };

export interface EditionSources {
  repository: Pick<TrackRepository, 'getByDate'>;
  extras: Pick<ExtraReader, 'listExtras'>;
}

const dailyCutoff = (date: IsoDate) => Date.parse(extraPlaylistCutoff(date));
/** UTC−12 es la última zona en empezar una fecha: 12 horas después que UTC. */
const DAILY_START_OFFSET_MS = 12 * 3_600_000;

function noteIssue(note: string | undefined) {
  return findDescriptionIssues(note).length > 0 ? 'EDITION_INVALID_ENGLISH_NOTE' : undefined;
}

function fromTrack(track: DailyTrack): DueEdition {
  const key = track.date;
  if (findIncompleteFields(track).length > 0) {
    return { ok: false, key, reason: 'EDITION_TRACK_NOT_PUBLISHABLE' };
  }
  const issue = noteIssue(track.descriptionEn);
  if (issue) return { ok: false, key, reason: issue };
  return {
    ok: true,
    key,
    edition: {
      key,
      kind: 'daily',
      editionDate: track.date,
      folio: folioOf(track.date),
      title: track.title,
      artist: track.artist,
      album: track.album,
      releaseYear: track.releaseYear,
      note: track.descriptionEn!,
      permalink: editionPermalink(key),
    },
  };
}

function fromExtra(extra: ExtraEdition): DueEdition {
  const key = extraKey(extra.editionDate, extra.id);
  const issue = noteIssue(extra.descriptionEn);
  if (issue) return { ok: false, key, reason: issue };
  return {
    ok: true,
    key,
    edition: {
      key,
      kind: 'extra',
      editionDate: extra.editionDate,
      title: extra.title,
      artist: extra.artist,
      album: extra.album,
      releaseYear: extra.releaseYear,
      note: extra.descriptionEn,
      permalink: editionPermalink(key),
    },
  };
}

/** Ediciones visibles cuyo plazo de distribución sigue abierto, en orden editorial. */
export async function dueEditions(sources: EditionSources, now: Date): Promise<DueEdition[]> {
  const today = getEditorialDate(now);
  const due: { order: string; item: DueEdition }[] = [];

  // La única fecha que ya empezó en todas las zonas y todavía no terminó en ninguna de ellas.
  const daily = getEditorialDate(new Date(now.getTime() - DAILY_START_OFFSET_MS));
  if (isPublishedDate(daily, today)) {
    const track = await sources.repository.getByDate(daily);
    const item: DueEdition = track
      ? fromTrack(track)
      : { ok: false, key: daily, reason: 'EDITION_TRACK_NOT_FOUND' };
    due.push({ order: `${daily}#0`, item });
  }

  const extras = await sources.extras.listExtras({
    from: addDays(today, -1),
    to: addDays(today, 1),
  });
  for (const extra of extras) {
    if (
      extra.editionDate < PUBLICATION_START_DATE ||
      !isExtraVisible(extra, now) ||
      now.getTime() >= dailyCutoff(extra.editionDate)
    ) {
      continue;
    }
    due.push({
      order: `${extra.editionDate}#1#${extra.publishAt}#${extra.id}`,
      item: fromExtra(extra),
    });
  }

  return due.sort((a, b) => a.order.localeCompare(b.order)).map(({ item }) => item);
}

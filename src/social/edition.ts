/**
 * Qué ediciones toca distribuir ahora. Una ordinaria desde que empieza su fecha UTC y una
 * extraordinaria desde su `publishAt`; ambas hasta que su fecha terminó en todas las zonas (el
 * mismo corte que la playlist, D+1 a las 12:00 UTC). Nunca se lee una fecha que todavía no empezó.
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

export const SITE_ORIGIN = 'https://daywave.matiasgaleano.dev';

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

  for (const date of [addDays(today, -1), today]) {
    if (!isPublishedDate(date, today) || now.getTime() >= dailyCutoff(date)) continue;
    const track = await sources.repository.getByDate(date);
    const item: DueEdition = track
      ? fromTrack(track)
      : { ok: false, key: date, reason: 'EDITION_TRACK_NOT_FOUND' };
    due.push({ order: `${date}#0`, item });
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

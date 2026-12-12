/**
 * Nota de X de una entrada y el post que arma con ella. Solo prepara y valida: nunca publica.
 * El post sale del mismo compositor que usa el bot (`composeXPost`).
 */
import { createHash } from 'node:crypto';
import type { IsoDate } from '../shared/dates.ts';
import { findDescriptionIssues } from '../tracks/description.ts';
import {
  composeXPost,
  hasAdditionalUrl,
  X_POST_MAX_WEIGHT,
  xEditionUrl,
  type XPostResult,
} from '../x-posts/post-text.ts';
import { candidateOf, fingerprintOf, notesHashOf, type Song } from './context.ts';
import type { Entry } from './types.ts';

/** Zona del ciclo semanal: las próximas publicaciones empiezan mañana en Buenos Aires. */
export const X_NEXT_TIME_ZONE = 'America/Argentina/Buenos_Aires';
export const X_NEXT_DEFAULT_COUNT = 10;
export const X_NEXT_MAX_COUNT = 60;

export type XPostStatus = 'approved' | 'pending' | 'invalid' | 'incomplete';

export interface XPostView {
  date: IsoDate;
  folio: string;
  entryId?: string;
  title?: string;
  artist?: string;
  /** Post completo, aunque supere el límite: nunca se recorta. */
  text?: string;
  weight?: number;
  status: XPostStatus;
  /** Aprobado y con la edición en condiciones de proyectarse: listo para programar. */
  ready: boolean;
  /** Problemas del texto para X. */
  issues: string[];
  /** Lo que impide proyectar la edición (mismos motivos que la proyección pública). */
  blockers: string[];
}

const MISSING = 'falta la nota de X';
const STALE = 'aprobación vencida';

/** Número de edición: día del año con tres cifras. */
export function folioOf(date: IsoDate): string {
  const day =
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${date.slice(0, 4)}-01-01T00:00:00Z`)) /
    86_400_000;
  return String(day + 1).padStart(3, '0');
}

/** Problemas del texto en sí; vacío si es válido o si todavía no hay texto. */
export function xNoteIssues(entry: Entry): string[] {
  const text = entry.xNote?.text;
  if (text === undefined) return [];
  const issues = findDescriptionIssues(text).map((issue) => `nota de X: ${issue}`);
  if (text.includes('#')) issues.push('lleva hashtags (los agrega el post)');
  if (hasAdditionalUrl(text)) issues.push('lleva un enlace o dominio');
  if (/\p{RGI_Emoji}/v.test(text)) issues.push('lleva emojis');
  if (/(?:…|\.\.\.)$/u.test(text)) issues.push('termina en puntos suspensivos (parece recortada)');
  const web = entry.notes.en?.trim();
  if (web !== undefined && web !== '') {
    if (text === web) issues.push('igual a la nota web en inglés');
    else if (web.startsWith(text.replace(/[\s.…]+$/u, ''))) {
      issues.push('recorte de la nota web en inglés');
    }
  }
  return issues;
}

/** Lo que aprueba Mati: el texto, los datos del post, las notas web y la fecha. */
export const xNoteHashOf = (entry: Entry, song: Song) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        entry.xNote?.text ?? null,
        fingerprintOf(song),
        notesHashOf(entry),
        entry.date ?? null,
      ]),
    )
    .digest('hex')
    .slice(0, 32);

export const xNoteApproved = (entry: Entry, song: Song) =>
  entry.xNote !== undefined &&
  entry.xNoteApproval?.revision === entry.xNote.revision &&
  entry.xNoteApproval.hash === xNoteHashOf(entry, song);

/** Post de la entrada para `date`, con los mismos datos que la proyección pública. */
export function composeEntryXPost(entry: Entry, song: Song, date: IsoDate): XPostResult {
  const { album, year } = candidateOf(song);
  return composeXPost(
    {
      title: song.work.title.value,
      artist: song.recording.credit,
      album: album ?? '',
      releaseYear: year ?? 0,
      ...(entry.xNote && { note: entry.xNote.text }),
    },
    xEditionUrl(date),
  );
}

/** Problema del post compuesto, o `undefined` si entra en X. */
export function xPostIssue(post: XPostResult): string | undefined {
  if (post.ok) return undefined;
  switch (post.reason) {
    case 'TOO_LONG':
      return `supera ${X_POST_MAX_WEIGHT} (${post.weight})`;
    case 'EMOJI_NOT_ALLOWED':
      return 'lleva emojis';
    case 'ADDITIONAL_URL':
      return 'lleva un enlace o dominio';
    case 'INCOMPLETE_TRACK':
      return 'faltan datos del catálogo para el post';
  }
}

/** Estado del post de una fecha. Sin entrada, la fecha está incompleta. */
export function viewXPost(
  date: IsoDate,
  blockers: string[],
  found?: { entry: Entry; song: Song },
): XPostView {
  const base = { date, folio: folioOf(date) };
  if (!found) return { ...base, status: 'incomplete', ready: false, issues: [], blockers };
  const { entry, song } = found;
  const identity = {
    ...base,
    entryId: entry.id,
    title: song.work.title.value,
    artist: song.recording.credit,
  };
  if (!entry.xNote) {
    return { ...identity, status: 'incomplete', ready: false, issues: [MISSING], blockers };
  }
  const post = composeEntryXPost(entry, song, date);
  const composed =
    post.ok || post.reason === 'TOO_LONG' ? { text: post.text, weight: post.weight } : {};
  const postIssue = xPostIssue(post);
  const issues = [...new Set([...xNoteIssues(entry), ...(postIssue ? [postIssue] : [])])];
  let status: XPostStatus;
  if (!post.ok && post.reason === 'INCOMPLETE_TRACK') status = 'incomplete';
  else if (issues.length > 0) status = 'invalid';
  else if (xNoteApproved(entry, song)) status = 'approved';
  else {
    status = 'pending';
    if (entry.xNoteApproval) issues.push(STALE);
  }
  return {
    ...identity,
    ...composed,
    status,
    ready: status === 'approved' && blockers.length === 0,
    issues,
    blockers,
  };
}

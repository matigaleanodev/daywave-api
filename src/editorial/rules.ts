/**
 * Motor determinista de reglas. Función pura: no conoce proveedores, persistencia ni modelos.
 * Los criterios de juicio (profundidad, sorpresa, valor artístico...) no se calculan aquí.
 */
import type { IsoDate } from '../shared/dates.ts';
import {
  ALBUM_WINDOW_DAYS,
  ARTIST_WINDOW_DAYS,
  ARTIST_YEARLY_REFERENCE,
  RELATED_WINDOW_DAYS,
  RULES_VERSION,
  type Actor,
  type EditorialException,
  type Evaluation,
  type RuleResult,
} from './types.ts';

export interface SongFacts {
  workId: string;
  /** Artista principal: el de la grabación elegida. */
  artistId: string;
  artistName: string;
  /** Otros artistas de la obra, para la preferencia F-2. */
  relatedArtistIds: string[];
  relatedMbids: string[];
  artistMbid?: string;
  titleKey: string;
  provisional: boolean;
  albumKey?: string;
}

export interface Assigned extends SongFacts {
  date: IsoDate;
  entryId: string;
}

export interface Candidate extends SongFacts {
  album?: string;
  year?: number;
  genre: 'accepted' | 'rejected' | 'review';
  confidence: 'high' | 'medium' | 'low';
  recognized: boolean;
  /** Casos abiertos del catálogo que afectan a esta obra o grabación. */
  openCases: { field: string; message: string }[];
  dateBound?: IsoDate;
}

export interface RuleInput {
  candidate: Candidate;
  /** Sin fecha se evalúa solo lo propio de la canción (al aprobar). */
  date?: IsoDate;
  /** Otras ediciones asignadas, anteriores y posteriores. */
  others?: Assigned[];
  /** Fechas publicadas fuera del modelo editorial (cargas antiguas sin adoptar). */
  unadopted?: IsoDate[];
  vetoed?: { work?: string | undefined; artist?: string | undefined };
  exception?: EditorialException | undefined;
  actor?: Actor;
  /** Revisiones que Mati ya resolvió para esta propuesta o fecha. */
  accepted?: readonly string[];
  /** Evalúa una extraordinaria: D-12 exige que la pida Mati con un motivo registrado. */
  extra?: { reason: string | undefined };
}

const DAY_MS = 86_400_000;
export const daysApart = (a: IsoDate, b: IsoDate) =>
  Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS;

function exceptionProblem(exception: EditorialException, actor: Actor): string | undefined {
  if (!['E-1', 'E-2', 'E-3'].includes(exception.kind)) return 'tipo de excepción desconocido';
  if (!exception.reason.trim()) return 'la excepción necesita un motivo';
  if (exception.kind === 'E-3') {
    return actor === 'mati' ? undefined : 'E-3 es solo una decisión de Mati';
  }
  return exception.evidence?.trim() ? undefined : `${exception.kind} necesita evidencia verificada`;
}

export function evaluate({
  candidate,
  date,
  others = [],
  unadopted = [],
  vetoed = {},
  exception,
  actor = 'mati',
  accepted = [],
  extra,
}: RuleInput): Evaluation {
  const evaluated: RuleResult[] = [];
  const exceptionsUsed: EditorialException[] = [];
  const add = (
    rule: string,
    outcome: RuleResult['outcome'],
    message: string,
    code: string = rule,
  ) => evaluated.push({ rule, outcome, code, message });
  const review = (rule: string, code: string, message: string) =>
    accepted.includes(code)
      ? add(rule, 'pass', `${message} (resuelto por Mati)`, code)
      : add(rule, 'review', message, code);

  if (extra) {
    if (actor !== 'mati') add('D-12', 'block', 'solo Mati pide extraordinarias', 'request');
    else if (!extra.reason?.trim())
      add('D-12', 'block', 'falta el motivo de la solicitud', 'request');
    else add('D-12', 'pass', 'solicitud explícita de Mati registrada');
  }

  if (vetoed.work) add('D-10', 'block', `obra vetada: ${vetoed.work}`, 'veto-work');
  if (vetoed.artist) add('D-10', 'block', `artista vetado: ${vetoed.artist}`, 'veto-artist');
  if (!vetoed.work && !vetoed.artist) add('D-10', 'pass', 'sin vetos vigentes');

  if (candidate.genre === 'rejected') add('D-3', 'block', 'género excluido', 'genre-excluded');
  else if (candidate.genre === 'review') review('D-3', 'genre', 'género dudoso');
  else add('D-3', 'pass', 'género admitido');

  const missing = [
    !candidate.album && 'álbum',
    candidate.year === undefined && 'año',
    !candidate.artistName && 'artista',
  ].filter(Boolean);
  if (missing.length > 0) add('D-7', 'block', `faltan datos: ${missing.join(', ')}`, 'data');
  else add('D-7', 'pass', 'datos obligatorios presentes');

  for (const open of candidate.openCases) {
    review('D-5', `case:${open.field}`, `${open.field}: ${open.message}`);
  }
  if (candidate.confidence === 'low') review('D-5', 'confidence', 'confianza baja en los datos');
  if (!candidate.recognized) {
    add('recognition', 'warn', 'sin señales de reconocimiento registradas');
  }

  if (date !== undefined) {
    const year = date.slice(0, 4);
    const sameYear = others.filter((o) => o.date.startsWith(year));
    const occupied = unadopted.filter(
      (d) => d.startsWith(year) || daysApart(d, date) < ARTIST_WINDOW_DAYS,
    );
    if (occupied.length > 0) {
      add(
        'D-1',
        'block',
        `hay ediciones cargadas fuera del modelo editorial y sin adoptar: ${occupied.join(', ')}`,
        'unadopted',
      );
    }

    const repeated = sameYear.find((o) => o.workId === candidate.workId);
    if (repeated)
      add('D-1', 'block', `la obra ya ocupa ${repeated.date} en ${year}`, 'work-repeat');
    else add('D-1', 'pass', `obra sin uso en ${year}`);

    const twins = sameYear.filter(
      (o) =>
        o.workId !== candidate.workId &&
        o.titleKey === candidate.titleKey &&
        (o.provisional || candidate.provisional || o.artistId === candidate.artistId),
    );
    if (twins.length > 0) {
      review(
        'D-1',
        // El código nombra las obras: aceptarlo no acepta colisiones con otras.
        `title-collision:${[...new Set(twins.map((t) => t.workId))].sort().join('+')}`,
        `mismo título en otra obra (${twins.map((t) => t.date).join(', ')}): posible duplicado o versión`,
      );
    }

    const near = others.filter(
      (o) => o.artistId === candidate.artistId && daysApart(o.date, date) < ARTIST_WINDOW_DAYS,
    );
    const problem = exception && exceptionProblem(exception, actor);
    if (problem) add('D-2', 'block', problem, 'exception-invalid');
    if (near.length > 0) {
      const where = `artista a menos de ${ARTIST_WINDOW_DAYS} días (${near.map((n) => n.date).join(', ')})`;
      if (exception && !problem) {
        add('D-2', 'excepted', `${where}; ${exception.kind}: ${exception.reason}`, 'artist-window');
        exceptionsUsed.push(exception);
      } else add('D-2', 'block', where, 'artist-window');
    } else add('D-2', 'pass', `artista separado al menos ${ARTIST_WINDOW_DAYS} días`);

    if (candidate.dateBound && candidate.dateBound !== date) {
      add(
        'D-7',
        'block',
        `las notas se escribieron para ${candidate.dateBound}: hacen falta notas nuevas`,
        'date-bound-notes',
      );
    }

    const album = others.filter(
      (o) =>
        candidate.albumKey !== undefined &&
        o.albumKey === candidate.albumKey &&
        o.artistId === candidate.artistId &&
        daysApart(o.date, date) < ALBUM_WINDOW_DAYS,
    );
    if (album.length > 0) add('F-1', 'warn', `mismo álbum a menos de ${ALBUM_WINDOW_DAYS} días`);
    const related = others.filter(
      (o) =>
        o.artistId !== candidate.artistId &&
        daysApart(o.date, date) < RELATED_WINDOW_DAYS &&
        (candidate.relatedArtistIds.includes(o.artistId) ||
          (o.artistMbid !== undefined && candidate.relatedMbids.includes(o.artistMbid)) ||
          (candidate.artistMbid !== undefined && o.relatedMbids.includes(candidate.artistMbid))),
    );
    if (related.length > 0) {
      add('F-2', 'warn', `artistas relacionados a menos de ${RELATED_WINDOW_DAYS} días`);
    }
    const yearly = sameYear.filter((o) => o.artistId === candidate.artistId).length;
    if (yearly >= ARTIST_YEARLY_REFERENCE) {
      add('F-3', 'warn', `sería la canción ${yearly + 1} del artista en ${year}`);
    }
  }

  const only = (outcome: RuleResult['outcome']) => evaluated.filter((r) => r.outcome === outcome);
  return {
    blocking: only('block'),
    review: only('review'),
    warnings: only('warn'),
    exceptionsUsed,
    evaluated,
    rulesVersion: RULES_VERSION,
  };
}

import { EXTRA_ID_PATTERN, toPublicExtraFields, type ExtraEdition } from '../editorial/extra.ts';
import type { ExtraReader } from '../editorial/extra-reader.ts';
import { isIsoDate, type IsoDate } from '../shared/dates.ts';
import { findDescriptionIssues } from '../tracks/description.ts';
import { PUBLICATION_START_DATE } from '../tracks/publication.ts';

/**
 * Lo que la API pública necesita de una edición extraordinaria aprobada (partición `EXTRA`). La
 * fuente puede traer más campos (motivo, actor, versiones): `toPublicExtra` los descarta.
 */
export interface ExtraProjection {
  /** Fecha editorial; con `id` forma la identidad `fecha#id`. */
  date: IsoDate;
  id: string;
  /** Instante absoluto de publicación, ISO 8601 en UTC. */
  publishAt: string;
  title: string;
  artist: string;
  album: string;
  releaseYear: number;
  description?: string;
  descriptionEn?: string;
  /** Obra y grabación propias: solo para resolver la reproducción, nunca salen en la respuesta. */
  workId?: string;
  recordingId?: string;
}

/**
 * Puerto de lectura: solo extraordinarias aprobadas, futuras incluidas. La visibilidad (instante
 * de publicación, lanzamiento, completitud) la decide la API con el reloj del servidor.
 */
export interface ExtraSource {
  list(): Promise<ExtraProjection[]>;
  get(date: IsoDate, id: string): Promise<ExtraProjection | null>;
}

/**
 * Campos públicos de una extraordinaria: nunca motivo, actor, versiones, identificadores internos
 * ni datos de Spotify.
 */
export interface PublicExtra {
  date: IsoDate;
  id: string;
  publishAt: string;
  title: string;
  artist: string;
  album: string;
  releaseYear: number;
  description: string;
  descriptionEn: string;
}

/** Segmento `id` de la ruta (el `#` de la clave nunca viaja en la URL): formato del dominio. */
export const EXTRA_ID = EXTRA_ID_PATTERN;

/** Instante ISO 8601 en UTC, con milisegundos opcionales y `Z` (mismo formato que el dominio). */
export const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

/** Milisegundos del instante, o NaN si no es un ISO 8601 UTC válido. */
export function instantOf(value: unknown): number {
  if (typeof value !== 'string' || !UTC_INSTANT.test(value)) return Number.NaN;
  const ms = Date.parse(value);
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value.slice(0, 10)
    ? Number.NaN
    : ms;
}

const TEXT = ['title', 'artist', 'album', 'descriptionEn'] as const;

/** Una extraordinaria incompleta equivale a "todavía no disponible", como una ordinaria. */
function isComplete(extra: ExtraProjection): boolean {
  return (
    isIsoDate(extra.date) &&
    EXTRA_ID.test(extra.id) &&
    TEXT.every((field) => typeof extra[field] === 'string' && extra[field].trim() !== '') &&
    Number.isInteger(extra.releaseYear) &&
    findDescriptionIssues(extra.description).length === 0
  );
}

/**
 * Pública desde su `publishAt` (instante absoluto, igual para todos los visitantes), nunca antes
 * del lanzamiento y solo completa.
 */
export function isVisibleExtra(
  extra: ExtraProjection,
  now: Date,
  start: IsoDate = PUBLICATION_START_DATE,
): boolean {
  const at = instantOf(extra.publishAt);
  return !Number.isNaN(at) && at <= now.getTime() && extra.date >= start && isComplete(extra);
}

export function toPublicExtra(extra: ExtraProjection): PublicExtra {
  return {
    date: extra.date,
    id: extra.id,
    publishAt: new Date(instantOf(extra.publishAt)).toISOString(),
    title: extra.title,
    artist: extra.artist,
    album: extra.album,
    releaseYear: extra.releaseYear,
    description: extra.description as string,
    descriptionEn: extra.descriptionEn as string,
  };
}

/** Posición en el orden público: `publishAt` y la clave `fecha#id` como desempate. */
export interface ExtraPosition {
  publishAt: string;
  key: string;
}

export const extraKey = (extra: Pick<ExtraProjection, 'date' | 'id'>) =>
  `${extra.date}#${extra.id}`;

const positionOf = (extra: ExtraProjection): ExtraPosition => ({
  publishAt: new Date(instantOf(extra.publishAt)).toISOString(),
  key: extraKey(extra),
});

/** Comparación descendente: primero la más reciente. */
export function compareExtras(a: ExtraProjection, b: ExtraProjection): number {
  return comparePositions(positionOf(b), positionOf(a));
}

function comparePositions(a: ExtraPosition, b: ExtraPosition): number {
  if (a.publishAt !== b.publishAt) return a.publishAt < b.publishAt ? -1 : 1;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** Estrictamente anterior (más antigua) que la posición del cursor. */
export const isBefore = (extra: ExtraProjection, cursor: ExtraPosition) =>
  comparePositions(positionOf(extra), cursor) < 0;

export function encodeExtraCursor(position: ExtraPosition): string {
  return Buffer.from(`${position.publishAt}|${position.key}`, 'utf8').toString('base64url');
}

export function decodeExtraCursor(cursor: string): ExtraPosition | null {
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  const [publishAt, key, ...rest] = decoded.split('|');
  if (rest.length > 0 || publishAt === undefined || key === undefined) return null;
  const separator = key.indexOf('#');
  const date = key.slice(0, separator);
  const id = key.slice(separator + 1);
  if (
    separator < 0 ||
    !isIsoDate(date) ||
    !EXTRA_ID.test(id) ||
    Number.isNaN(instantOf(publishAt)) ||
    new Date(instantOf(publishAt)).toISOString() !== publishAt
  ) {
    return null;
  }
  const position = { publishAt, key };
  return encodeExtraCursor(position) === cursor ? position : null;
}

/**
 * Adaptador del lector del dominio: solo pasa la lista blanca pública (`toPublicExtraFields`) más
 * la obra y la grabación para la reproducción, así ningún campo interno ni heredado (por ejemplo,
 * un ID de Spotify) puede llegar a la respuesta aunque cambie la entidad.
 */
export function extraSourceFrom(reader: ExtraReader): ExtraSource {
  const project = (extra: ExtraEdition): ExtraProjection => {
    const { id, date, publishAt, title, artist, album, releaseYear, description, descriptionEn } =
      toPublicExtraFields(extra);
    return {
      id,
      date,
      publishAt,
      title,
      artist,
      album,
      releaseYear,
      description,
      descriptionEn,
      workId: extra.workId,
      recordingId: extra.recordingId,
    };
  };
  return {
    list: async () => (await reader.listExtras()).map(project),
    get: async (date, id) => {
      const extra = await reader.getExtra(date, id);
      return extra ? project(extra) : null;
    },
  };
}

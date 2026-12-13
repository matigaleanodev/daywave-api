/**
 * Edición extraordinaria: una canción adicional en un día, solo por pedido explícito de Mati
 * (D-12). No tiene número, no reemplaza ni mueve la edición ordinaria y se ve desde un instante
 * absoluto (`publishAt`), sin depender de la zona del visitante.
 */
import { addDays, isIsoDate, type IsoDate } from '../shared/dates.ts';
import type { EditorialException } from './types.ts';

export const EXTRA_PARTITION = 'EXTRA';
export const EXTRA_ID_PATTERN = /^ext_[A-Za-z0-9_-]{12}$/;
/** Instante ISO 8601 en UTC con milisegundos opcionales y `Z`. */
const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/** Ítem plano de la partición `EXTRA`. Solo existe aprobado y completo: lo pendiente no se guarda. */
export interface ExtraEdition {
  pk: typeof EXTRA_PARTITION;
  /** `<editionDate>#<id>`: varias extraordinarias de un mismo día no chocan. */
  date: string;
  version: number;
  id: string;
  editionDate: IsoDate;
  publishAt: string;
  title: string;
  artist: string;
  album: string;
  releaseYear: number;
  spotifyTrackId: string;
  spotifyUrl: string;
  description: string;
  descriptionEn: string;
  createdAt: string;
  workId: string;
  recordingId: string;
  artistId: string;
  approvedAt: string;
  rulesVersion: string;
  guideVersion?: string;
  promptVersion?: string;
  ephemerisId?: string;
  request: {
    reason: string;
    actor: 'mati';
    principal?: string;
    requestId: string;
    eventId: string;
    exception?: EditorialException;
    acceptedReviews: string[];
  };
}

/** Lo único que puede salir por la API pública: nada del pedido, del actor ni de las versiones. */
export type PublicExtraFields = Pick<
  ExtraEdition,
  | 'id'
  | 'publishAt'
  | 'title'
  | 'artist'
  | 'album'
  | 'releaseYear'
  | 'spotifyTrackId'
  | 'spotifyUrl'
  | 'description'
  | 'descriptionEn'
> & { date: IsoDate };

export const extraKey = (editionDate: IsoDate, id: string) => `${editionDate}#${id}`;

export function parseExtraKey(key: string): { editionDate: IsoDate; id: string } | null {
  const [editionDate = '', id = '', ...rest] = key.split('#');
  return rest.length === 0 && isIsoDate(editionDate) && EXTRA_ID_PATTERN.test(id)
    ? { editionDate, id }
    : null;
}

export const isInstant = (value: string) =>
  INSTANT_PATTERN.test(value) && !Number.isNaN(Date.parse(value));

/** Se ve desde su instante, igual para todo visitante. */
export const isExtraVisible = (extra: Pick<ExtraEdition, 'publishAt'>, now: Date) =>
  Date.parse(extra.publishAt) <= now.getTime();

/** Mismo corte que la ordinaria: D+1 a las 12:00 UTC, cuando la fecha terminó en toda zona. */
export const extraPlaylistCutoff = (editionDate: IsoDate) =>
  `${addDays(editionDate, 1)}T12:00:00.000Z`;

/**
 * Instantes en que la fecha editorial existe en alguna zona: desde que empieza en UTC+14 hasta
 * el corte de la playlist. Así una extraordinaria nunca entra a la playlist antes de verse.
 */
export const publishWindow = (editionDate: IsoDate) => ({
  from: `${addDays(editionDate, -1)}T10:00:00.000Z`,
  to: extraPlaylistCutoff(editionDate),
});

export function isWithinPublishWindow(editionDate: IsoDate, publishAt: string) {
  const { from, to } = publishWindow(editionDate);
  const at = Date.parse(publishAt);
  return at >= Date.parse(from) && at < Date.parse(to);
}

export function toPublicExtraFields(extra: ExtraEdition): PublicExtraFields {
  return {
    id: extra.id,
    date: extra.editionDate,
    publishAt: extra.publishAt,
    title: extra.title,
    artist: extra.artist,
    album: extra.album,
    releaseYear: extra.releaseYear,
    spotifyTrackId: extra.spotifyTrackId,
    spotifyUrl: extra.spotifyUrl,
    description: extra.description,
    descriptionEn: extra.descriptionEn,
  };
}

/** Orden editorial: fecha, instante de publicación, identificador. */
export const compareExtras = (
  a: Pick<ExtraEdition, 'editionDate' | 'publishAt' | 'id'>,
  b: Pick<ExtraEdition, 'editionDate' | 'publishAt' | 'id'>,
) =>
  a.editionDate.localeCompare(b.editionDate) ||
  Date.parse(a.publishAt) - Date.parse(b.publishAt) ||
  a.id.localeCompare(b.id);

/**
 * Reproducción bajo demanda (política de cero persistencia de Spotify).
 *
 * Daywave no guarda nada que provenga de Spotify: ni IDs, ni URI, ni URL, ni portadas, ni
 * disponibilidad, ni respuestas de su API. Cada vez que hace falta reproducir, comprobar o
 * sincronizar, la canción se resuelve desde los datos propios del catálogo (título, intérprete,
 * álbum, ISRC de MusicBrainz y duración) y el resultado se descarta al terminar la operación.
 * Lo único que se registra son veredictos propios (por ejemplo, «no disponible» o «ambiguo»).
 */
import type { LinkReason } from './link-provider.ts';

/** Objeciones que Mati puede aceptar para una grabación concreta. Nunca artista ni reproducción. */
export const TOLERABLE_REASONS = [
  'duration-unknown',
  'duration-mismatch',
  'other-version',
  'title-mismatch',
] as const satisfies readonly LinkReason[];
export type ToleratedReason = (typeof TOLERABLE_REASONS)[number];

export const isToleratedReason = (value: unknown): value is ToleratedReason =>
  (TOLERABLE_REASONS as readonly unknown[]).includes(value);

/** Lo que Daywave sabe de una grabación, sin ningún dato de Spotify. */
export interface PlaybackQuery {
  title: string;
  artist: string;
  altTitles?: string[] | undefined;
  altArtists?: string[] | undefined;
  album?: string | undefined;
  /** ISRC de fuentes independientes (MusicBrainz). */
  isrcs: string[];
  durationMs?: number | undefined;
  /** Objeciones aceptadas por Mati para esta grabación (dato propio). */
  tolerate?: readonly ToleratedReason[] | undefined;
}

/** Fallas técnicas: nunca justifican consumir un respaldo ni concluir indisponibilidad. */
export type ResolutionError = 'timeout' | 'rate-limited' | 'auth' | 'outage';

/**
 * Resultado de una resolución. `available` lleva el ID solo en memoria: quien lo recibe lo usa
 * para la operación en curso (responder, comprobar, agregar a la playlist) y lo descarta.
 */
export type Resolution =
  | { kind: 'available'; trackId: string }
  | { kind: 'unavailable'; reason: 'not-found' | 'not-playable' }
  | { kind: 'ambiguous'; reasons: LinkReason[] }
  | { kind: 'error'; error: ResolutionError; retryAfterMs?: number };

export interface ResolveScope {
  /** Se llama antes de cada solicitud HTTP; puede lanzar para cortar por presupuesto. */
  beforeRequest?: () => void;
}

export interface PlaybackResolver {
  resolve(query: PlaybackQuery, scope?: ResolveScope): Promise<Resolution>;
}

/** Veredicto propio, sin nada de lo que respondió el proveedor. Apto para registrar. */
export type ResolutionVerdict =
  | 'available'
  | 'unavailable'
  | 'ambiguous'
  | 'timeout'
  | 'rate-limited'
  | 'auth'
  | 'outage';

export const verdictOf = (resolution: Resolution): ResolutionVerdict =>
  resolution.kind === 'error' ? resolution.error : resolution.kind;

/** Las fallas técnicas no dicen nada sobre la canción. */
export const isTechnicalFailure = (
  resolution: Resolution,
): resolution is Extract<Resolution, { kind: 'error' }> => resolution.kind === 'error';

/** Enlace público de una pista, armado en el momento a partir de un ID en memoria. */
export const spotifyTrackUrl = (trackId: string) => `https://open.spotify.com/track/${trackId}`;

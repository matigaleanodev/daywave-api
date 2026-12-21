/**
 * Identificación propia de una grabación (`LINK`) y guardas de la política de cero persistencia
 * de Spotify: Daywave nunca recibe ni guarda IDs, URI, URL, portadas ni respuestas de Spotify.
 */
import { isToleratedReason, TOLERABLE_REASONS, type ToleratedReason } from '../links/playback.ts';
import type { Link } from './types.ts';

export const SPOTIFY_POLICY =
  'Daywave no guarda datos de Spotify (política de cero persistencia): no se aceptan IDs, URI ni URL de Spotify';

/** Mismo motivo para mensajes en inglés (entradas JSON de las cargas legadas). */
export const SPOTIFY_POLICY_EN =
  'not accepted: Daywave does not store Spotify data (zero Spotify persistence policy)';

/** Campos de Spotify de las versiones anteriores del modelo; nunca se copian a nada nuevo. */
export const SPOTIFY_FIELDS = [
  'spotifyTrackId',
  'spotifyUrl',
  'spotifyUri',
  'spotifyArtistId',
  'spotifyAlbumId',
  'coverUrl',
] as const;

/** Campos de un `LINK` legado (antes de la política). */
export const LEGACY_LINK_FIELDS = ['trackId', 'url', 'uri'] as const;

const SPOTIFY_TEXT =
  /open\.spotify\.com|spotify\.link|\bspotify:(?:track|album|artist|playlist|user|episode|show):/i;

/** ¿El valor parece una referencia de Spotify (URL, URI o ID de pista)? */
export const looksLikeSpotifyReference = (value: unknown): boolean =>
  typeof value === 'string' && (SPOTIFY_TEXT.test(value) || /^[A-Za-z0-9]{22}$/.test(value));

/** Busca en un objeto (a cualquier profundidad) campos o textos de Spotify. */
export function containsSpotifyData(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === 'string') return SPOTIFY_TEXT.test(value);
  if (Array.isArray(value)) return value.some((item) => containsSpotifyData(item, depth + 1));
  if (typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, item]) =>
      (SPOTIFY_FIELDS as readonly string[]).includes(key) ||
      /^spotify/i.test(key) ||
      containsSpotifyData(item, depth + 1),
  );
}

/** Campos de Spotify presentes en un objeto de entrada (para rechazarlo citando la política). */
export const spotifyFieldsIn = (record: Record<string, unknown>): string[] =>
  Object.keys(record).filter(
    (key) => (SPOTIFY_FIELDS as readonly string[]).includes(key) || /^spotify/i.test(key),
  );

/** Copia sin los campos de Spotify de modelos anteriores (para eventos y comparaciones). */
export function withoutSpotifyFields<T extends object>(item: T): T {
  return Object.fromEntries(
    Object.entries(item).filter(([key]) => !(SPOTIFY_FIELDS as readonly string[]).includes(key)),
  ) as T;
}

export interface LinkIdentification {
  identification: Link['identification'];
  tolerate?: readonly string[] | undefined;
}

/**
 * Valida una identificación pedida por Mati. `verified` no admite tolerancias; `accepted` exige
 * al menos una de `TOLERABLE_REASONS`. Devuelve los motivos sin duplicados y ordenados, o el error.
 */
export function parseIdentification(
  input: unknown,
): { ok: true; value: Pick<Link, 'identification' | 'tolerate'> } | { ok: false; error: string } {
  if (typeof input === 'string' || containsLegacyReference(input)) {
    return { ok: false, error: SPOTIFY_POLICY };
  }
  const { identification, tolerate } = (input ?? {}) as Partial<LinkIdentification>;
  if (identification !== 'verified' && identification !== 'accepted') {
    return { ok: false, error: 'La identificación debe ser verified o accepted' };
  }
  const reasons = [...new Set(tolerate ?? [])].sort();
  const invalid = reasons.filter((reason) => !isToleratedReason(reason));
  if (invalid.length > 0) {
    return {
      ok: false,
      error: `Tolerancias no admitidas: ${invalid.join(', ')} (válidas: ${TOLERABLE_REASONS.join(', ')})`,
    };
  }
  if (identification === 'verified' && reasons.length > 0) {
    return { ok: false, error: 'Una identificación verified no admite tolerancias' };
  }
  if (identification === 'accepted' && reasons.length === 0) {
    return { ok: false, error: 'Una identificación accepted exige al menos una tolerancia' };
  }
  return {
    ok: true,
    value: {
      identification,
      ...(reasons.length > 0 && { tolerate: reasons as ToleratedReason[] }),
    },
  };
}

/** ¿Trae una referencia de Spotify (campos legados de `LINK`, campos `spotify*` o textos)? */
export function containsLegacyReference(input: unknown) {
  if (input === null || typeof input !== 'object') return false;
  return LEGACY_LINK_FIELDS.some((key) => Object.hasOwn(input, key)) || containsSpotifyData(input);
}

/**
 * Lo único que se lee de un `LINK` guardado: la identificación propia. Un ítem legado (con
 * `trackId`/`url`, anterior a la política) cuenta como `verified` sin tolerancias hasta que se
 * limpie, y de él no se copia nada más.
 */
export function identificationOf(
  link: Partial<Link> | null | undefined,
): Pick<Link, 'identification' | 'tolerate'> | undefined {
  if (!link) return undefined;
  if (link.identification === 'verified' || link.identification === 'accepted') {
    const tolerate = (link.tolerate ?? []).filter(isToleratedReason);
    return {
      identification: link.identification,
      ...(tolerate.length > 0 && { tolerate: [...tolerate].sort() }),
    };
  }
  return { identification: 'verified' };
}

export const sameIdentification = (
  a: Pick<Link, 'identification' | 'tolerate'> | undefined,
  b: Pick<Link, 'identification' | 'tolerate'> | undefined,
) =>
  a?.identification === b?.identification &&
  [...(a?.tolerate ?? [])].sort().join(',') === [...(b?.tolerate ?? [])].sort().join(',');

/**
 * Identificación pedida por línea de órdenes (`--identification`, `--tolerate`). Rechaza
 * `--spotify` citando la política. La validación completa la hace `parseIdentification`.
 */
export function identificationFromOptions(options: {
  spotify?: string | undefined;
  identification?: string | undefined;
  tolerate?: string | undefined;
}): LinkIdentification {
  if (options.spotify !== undefined) throw new Error(`--spotify: ${SPOTIFY_POLICY}`);
  const { identification } = options;
  if (identification !== 'verified' && identification !== 'accepted')
    throw new Error('--identification debe ser verified o accepted');
  const tolerate = options.tolerate?.split(',').filter(Boolean) ?? [];
  return { identification, ...(tolerate.length > 0 && { tolerate }) };
}

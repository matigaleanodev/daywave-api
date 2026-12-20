/**
 * Detector de datos de Spotify para la política de cero persistencia. Puro: recorre un valor y
 * devuelve las rutas (nunca los valores) donde hay algo que vino del proveedor.
 *
 * Criterios:
 * - Claves prohibidas en cualquier lugar: IDs, URI, URL y portadas de Spotify y campos con nombre
 *   de la API web (`external_urls`, `is_playable`, `album_type`...). `popularity` solo si es un
 *   número (la de Spotify va de 0 a 100; las métricas propias del curador son objetos) y `uri`
 *   solo si es texto.
 * - Valores con forma de Spotify: dominios `open.spotify.com`, `api.spotify.com`,
 *   `accounts.spotify.com`, `scdn.co` (incluye `i.scdn.co`), `spotifycdn.com` y URI `spotify:…`.
 * - Por contexto del ítem (`pk`):
 *   - `LINK`: `url` (el enlace legado guardaba la URL de la pista).
 *   - `PLAYLIST#<año>`: `leftovers` (IDs anteriores de la fecha).
 *   - `EVENT#<año>` con acción `linked`: `before` y `after` de texto (eran IDs de pista).
 *   - `CLAIM` y `ARTIST` con clave de orden `id#…`: la clave es un ID de Spotify (reservas del
 *     repositorio legado).
 * - Excepción documentada: el ítem `PLAYLIST` (playlist anual propia) conserva `playlistId` y `url`
 *   por decisión de Mati. No alcanza a ningún otro ítem ni a otros campos de ese ítem.
 * - Las claves del ítem (`pk`, `date`) se informan como ruta, pero nunca se reescriben: solo se
 *   puede borrar el ítem (ver `purge.ts`).
 */

/** Marca propia que deja la limpieza en eventos y órdenes depuradas: no es dato de Spotify. */
export const REDACTION_MARK = 'spotifyRedactedAt';

const FORBIDDEN_KEYS = new Set([
  'spotifyTrackId',
  'spotifyUrl',
  'spotifyUri',
  'spotifyArtistId',
  'spotifyAlbumId',
  'spotifyId',
  'coverUrl',
  'trackId',
  'track_id',
  'trackUri',
  'is_playable',
  'is_local',
  'external_urls',
  'external_ids',
  'album_type',
  'preview_url',
  'available_markets',
  'linked_from',
]);

const SPOTIFY_VALUE =
  /open\.spotify\.com|api\.spotify\.com|accounts\.spotify\.com|\bscdn\.co\b|\bspotifycdn\.com|\bspotify:(track|album|artist|playlist|user|episode|show|local):/i;

/** Playlist anual propia: se conserva por decisión de Mati. */
export const OWN_PLAYLIST_PARTITION = 'PLAYLIST';
const OWN_PLAYLIST_FIELDS = new Set(['playlistId', 'url']);
/** Particiones del repositorio legado cuyas claves `id#…` son IDs de Spotify. */
export const LEGACY_ID_KEY_PARTITIONS = new Set(['CLAIM', 'ARTIST']);
const PLAYLIST_ENTRIES = /^PLAYLIST#\d{4}$/;

interface ItemContext {
  pk: string;
  /** Acción del evento editorial (`data.action`), si el ítem es un evento. */
  action?: string;
}

export const isSpotifyValue = (value: string) => SPOTIFY_VALUE.test(value);

/** Clave de orden de una reserva legada por ID de Spotify. */
export const isLegacyIdKey = (pk: string, date: string) =>
  LEGACY_ID_KEY_PARTITIONS.has(pk) && date.startsWith('id#');

function itemContext(value: Record<string, unknown>): ItemContext | undefined {
  if (typeof value.pk !== 'string' || typeof value.date !== 'string') return undefined;
  const data = value.data as { action?: unknown } | undefined;
  const action =
    value.pk.startsWith('EVENT#') && typeof data?.action === 'string' ? data.action : undefined;
  return { pk: value.pk, ...(action && { action }) };
}

/**
 * `true` si la entrada `key: value` es dato de Spotify y se informa (o se quita) entera.
 * `depth` es la profundidad dentro del ítem: 0 son sus atributos.
 */
function isSpotifyEntry(
  key: string | number,
  value: unknown,
  ctx: ItemContext | undefined,
  depth: number,
): boolean {
  if (typeof key === 'string') {
    if (ctx?.pk === OWN_PLAYLIST_PARTITION && depth === 0 && OWN_PLAYLIST_FIELDS.has(key)) {
      return false;
    }
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (key === 'popularity' && typeof value === 'number') return true;
    if (key === 'uri' && typeof value === 'string') return true;
    if (ctx?.pk === 'LINK' && key === 'url') return true;
    if (ctx && PLAYLIST_ENTRIES.test(ctx.pk) && key === 'leftovers') return true;
    if (
      ctx?.action === 'linked' &&
      depth === 1 &&
      (key === 'before' || key === 'after') &&
      typeof value === 'string'
    ) {
      return true;
    }
    if (depth === 0 && key === 'date' && ctx && typeof value === 'string') {
      if (isLegacyIdKey(ctx.pk, value)) return true;
    }
  }
  return typeof value === 'string' && isSpotifyValue(value);
}

const join = (path: string, key: string | number) =>
  typeof key === 'number' ? `${path}[${key}]` : path ? `${path}.${key}` : key;

function walk(
  value: unknown,
  path: string,
  ctx: ItemContext | undefined,
  depth: number,
  found: string[],
): void {
  if (Array.isArray(value)) {
    value.forEach((inner, index) => {
      const at = join(path, index);
      if (isSpotifyEntry(index, inner, ctx, depth)) found.push(at);
      else walk(inner, at, ctx, depth + 1, found);
    });
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  // Cada objeto con `pk` y `date` es un ítem: sus atributos empiezan en profundidad 0.
  const own = itemContext(record);
  const context = own ?? ctx;
  const level = own ? 0 : depth;
  for (const [key, inner] of Object.entries(record)) {
    const at = join(path, key);
    if (isSpotifyEntry(key, inner, context, level)) found.push(at);
    else walk(inner, at, context, level + 1, found);
  }
}

/**
 * Ruta imprimible: índices como `[]` y cada segmento que no parezca un nombre de campo (p. ej. una
 * clave dinámica de un mapa, que podría ser un ID) como `<key>`. Los IDs de Spotify tienen 22
 * caracteres: un segmento de solo letras más corto no puede serlo.
 */
export function safePath(path: string): string {
  return path
    .replace(/\[\d+\]/g, '[]')
    .split('.')
    .map((segment) => {
      const [name = '', brackets = ''] = /^([^[]*)((?:\[\])*)$/.exec(segment)?.slice(1) ?? [];
      const known = /^[A-Za-z_]{1,21}$/.test(name) || name === '';
      return `${known ? name : '<key>'}${brackets}`;
    })
    .join('.');
}

/** Rutas con datos de Spotify (sin valores). Vacío si el valor está limpio. */
export function findSpotifyData(value: unknown, path = ''): string[] {
  const found: string[] = [];
  if (typeof value === 'string') {
    if (isSpotifyValue(value)) found.push(path);
    return found;
  }
  walk(value, path, undefined, 0, found);
  return found;
}

function redact(value: unknown, ctx: ItemContext | undefined, depth: number): unknown {
  if (Array.isArray(value)) {
    return value
      .filter((inner, index) => !isSpotifyEntry(index, inner, ctx, depth))
      .map((inner) => redact(inner, ctx, depth + 1));
  }
  if (value === null || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const own = itemContext(record);
  const context = own ?? ctx;
  const level = own ? 0 : depth;
  const result: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(record)) {
    // Las claves del ítem nunca se tocan: si son de Spotify, se borra el ítem entero.
    if (own && (key === 'pk' || key === 'date')) {
      result[key] = inner;
      continue;
    }
    if (!isSpotifyEntry(key, inner, context, level))
      result[key] = redact(inner, context, level + 1);
  }
  return result;
}

/**
 * Copia sin las entradas que `findSpotifyData` informa (mismo criterio), salvo las claves del
 * ítem. No muta el original.
 */
export function stripSpotifyData<T>(value: T): T {
  return redact(value, undefined, 0) as T;
}

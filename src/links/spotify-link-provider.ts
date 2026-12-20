import { coreTitle, normalizeArtist, versionKindOfTitle } from '../shared/text.ts';
import {
  DEFAULT_HTTP_POLICY,
  requestJson,
  HttpError,
  type HttpDependencies,
  type HttpPolicy,
} from '../shared/resilient-fetch.ts';
import type { AccessTokenProvider } from '../spotify/auth.ts';
import { SPOTIFY_API_URL, SPOTIFY_ID_PATTERN } from '../spotify/client.ts';
import { SpotifyAuthError, SpotifyRequestBudgetExhaustedError } from '../spotify/errors.ts';
import { TimeBudgetExhaustedError } from '../shared/time-budget.ts';
import type { LinkProvider, LinkQuery, LinkReason, LinkResult } from './link-provider.ts';
import type {
  PlaybackQuery,
  PlaybackResolver,
  Resolution,
  ResolutionError,
  ResolveScope,
} from './playback.ts';

const DURATION_TOLERANCE_MS = 5_000;
const LIVE_ALBUM = /\b(?:live|en vivo|ao vivo|unplugged|karaoke|tribute)\b/i;

interface RawTrack {
  id?: string;
  name?: string;
  duration_ms?: number;
  is_playable?: boolean;
  external_ids?: { isrc?: string };
  artists?: { name?: string }[];
  album?: { name?: string; album_type?: string; release_date?: string };
}

export interface SpotifyLinkOptions {
  tokens: AccessTokenProvider;
  market?: string;
  policy?: HttpPolicy;
  http?: HttpDependencies;
  now?: () => Date;
  baseUrl?: string;
}

/** Qué le falta a una pista para ser, sin dudas, la grabación buscada. */
function objections(track: RawTrack, query: LinkQuery): LinkReason[] {
  const reasons: LinkReason[] = [];
  const artist = normalizeArtist(track.artists?.[0]?.name ?? '');
  // "A y B" en el catálogo puede ser "A" más invitado en el proveedor.
  const known = [query.artist, ...(query.altArtists ?? [])].map(normalizeArtist);
  if (
    artist === '' ||
    !known.some(
      (w) => artist === w || new RegExp(`^${artist} (?:and|y|e|feat|ft|con|with) `, 'u').test(w),
    )
  ) {
    reasons.push('artist-mismatch');
  }
  const name = track.name ?? '';
  const bare = (value: string) => coreTitle(value.replace(/\s*\([^)]*\)/g, ''));
  const titles = [query.title, ...(query.altTitles ?? [])];
  if (!titles.some((t) => coreTitle(name) === coreTitle(t) || bare(name) === bare(t))) {
    reasons.push('title-mismatch');
  }
  if (
    versionKindOfTitle(name) !== versionKindOfTitle(query.title) ||
    (LIVE_ALBUM.test(track.album?.name ?? '') && !LIVE_ALBUM.test(query.album ?? ''))
  ) {
    reasons.push('other-version');
  }
  if (query.durationMs === undefined || track.duration_ms === undefined) {
    reasons.push('duration-unknown');
  } else if (Math.abs(query.durationMs - track.duration_ms) > DURATION_TOLERANCE_MS) {
    reasons.push('duration-mismatch');
  }
  if (track.is_playable === false) reasons.push('not-playable');
  return reasons;
}

export function createSpotifyLinkProvider({
  tokens,
  market = 'AR',
  policy = DEFAULT_HTTP_POLICY,
  http = {},
  now = () => new Date(),
  baseUrl = SPOTIFY_API_URL,
}: SpotifyLinkOptions): LinkProvider {
  const support = { seen: 0, withIsrc: 0 };
  /** Las credenciales son las de producción: tras un límite de cuota no se insiste. */
  let limited = false;

  async function search(q: string): Promise<RawTrack[]> {
    const params = new URLSearchParams({ q, type: 'track', limit: '10', market });
    const { json } = await requestJson(
      'Spotify search',
      `${baseUrl}/search?${params.toString()}`,
      { headers: { authorization: `Bearer ${await tokens.getAccessToken()}` } },
      policy,
      http,
    );
    const items = (json as { tracks?: { items?: (RawTrack | null)[] } } | undefined)?.tracks?.items;
    const found = (items ?? []).filter(
      (item): item is RawTrack => item !== null && SPOTIFY_ID_PATTERN.test(item.id ?? ''),
    );
    support.seen += found.length;
    support.withIsrc += found.filter((track) => track.external_ids?.isrc).length;
    return found;
  }

  const clean = (value: string) => value.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim();

  return {
    isrcSupport: () => ({ ...support }),

    async resolve(query): Promise<LinkResult> {
      const checkedAt = now().toISOString();
      if (limited) return { verdict: 'error', reasons: ['provider-error'], checkedAt };
      try {
        const byIsrc: RawTrack[] = [];
        for (const isrc of query.isrcs.slice(0, 5)) byIsrc.push(...(await search(`isrc:${isrc}`)));
        const isrcMatch = pick(byIsrc, query);
        const found =
          isrcMatch ??
          pick(
            await search(`track:"${clean(query.title)}" artist:"${clean(query.artist)}"`),
            query,
          ) ??
          pick(await search(`${clean(query.title)} ${clean(query.artist)}`), query);
        if (found) {
          return {
            verdict: 'verified',
            ...reference(found),
            method: isrcMatch ? 'isrc' : 'search',
            reasons: [],
            checkedAt,
          };
        }
        // Sin coincidencia limpia: la más cercana queda para que Mati la mire.
        const all = [...byIsrc, ...(await search(`${clean(query.title)} ${clean(query.artist)}`))];
        const closest = all
          .map((track) => ({ track, reasons: objections(track, query) }))
          .filter(({ reasons }) => !reasons.includes('artist-mismatch'))
          .sort((a, b) => a.reasons.length - b.reasons.length)[0];
        return closest
          ? {
              verdict: 'review',
              ...reference(closest.track),
              reasons: closest.reasons,
              checkedAt,
            }
          : { verdict: 'not-found', reasons: ['no-results'], checkedAt };
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        limited ||= error.status === 429;
        return { verdict: 'error', reasons: ['provider-error'], checkedAt };
      }
    },
  };
}

const reference = (track: RawTrack) => ({
  trackId: track.id as string,
  url: `https://open.spotify.com/track/${track.id}`,
});

/** La mejor de las pistas sin objeciones: la del álbum buscado, no recopilatorio, la más antigua. */
function pick(tracks: readonly RawTrack[], query: LinkQuery): RawTrack | undefined {
  return rank(
    tracks.filter((track) => objections(track, query).length === 0),
    query,
  )[0];
}

/** Orden determinista: el álbum buscado, no recopilatorio, la edición más antigua, el ID. */
function rank(tracks: readonly RawTrack[], query: LinkQuery): RawTrack[] {
  const album = query.album === undefined ? undefined : coreTitle(query.album);
  const key = (track: RawTrack) =>
    [
      coreTitle(track.album?.name ?? '') === album ? 0 : 1,
      track.album?.album_type === 'compilation' ? 1 : 0,
      track.album?.release_date ?? '9999',
      track.id,
    ].join('|');
  return [...tracks].sort((a, b) => key(a).localeCompare(key(b)));
}

export interface SpotifyPlaybackResolverOptions {
  tokens: AccessTokenProvider;
  market?: string;
  policy?: HttpPolicy;
  http?: HttpDependencies;
  baseUrl?: string;
}

const isRejectedQuery = (error: unknown) =>
  error instanceof HttpError &&
  error.kind === 'client-error' &&
  (error.status === 400 || error.status === 404);

/** Clasifica una falla sin mirar el cuerpo de la respuesta (puede traer datos del proveedor). */
function failureOf(error: unknown): { error: ResolutionError; retryAfterMs?: number } | undefined {
  const http =
    error instanceof SpotifyAuthError ? error.http : error instanceof HttpError ? error : undefined;
  if (error instanceof SpotifyAuthError && !http) return { error: 'auth' };
  if (!http) return undefined;
  if (http.status === 429 || http.kind === 'rate-limited' || http.kind === 'quota-exceeded') {
    return {
      error: 'rate-limited',
      ...(http.retryAfterMs !== undefined && { retryAfterMs: http.retryAfterMs }),
    };
  }
  if (http.kind === 'timeout') return { error: 'timeout' };
  if (http.status === 401 || http.status === 403 || error instanceof SpotifyAuthError) {
    return http.kind === 'server-error' || http.kind === 'network'
      ? { error: 'outage' }
      : { error: 'auth' };
  }
  // 5xx, red, JSON inválido u otra respuesta inesperada: indisponibilidad general del servicio.
  return { error: 'outage' };
}

/**
 * Resolución bajo demanda para el mercado de Argentina. Busca primero por cada ISRC propio, luego
 * por título e intérprete; nada de lo recibido sale de esta función salvo el veredicto y, si hay
 * una coincidencia limpia y reproducible, su ID para la operación en curso.
 *
 * - `available`: una pista sin objeciones (o solo con las que Mati aceptó) y reproducible.
 * - `unavailable`: no aparece ninguna pista del intérprete, o la única coincidencia no se puede
 *   reproducir en el mercado.
 * - `ambiguous`: hay pistas del intérprete, pero ninguna coincide sin dudas.
 * - `error`: timeout, límite de solicitudes, credenciales o caída del servicio. No concluye nada.
 */
export function createSpotifyPlaybackResolver({
  tokens,
  market = 'AR',
  policy = DEFAULT_HTTP_POLICY,
  http = {},
  baseUrl = SPOTIFY_API_URL,
}: SpotifyPlaybackResolverOptions): PlaybackResolver {
  const clean = (value: string) => value.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim();

  async function search(q: string, scope: ResolveScope | undefined): Promise<RawTrack[]> {
    const params = new URLSearchParams({ q, type: 'track', limit: '10', market });
    const token = await tokens.getAccessToken({
      ...(scope?.beforeRequest && { beforeRequest: scope.beforeRequest }),
    });
    const { json } = await requestJson(
      'Spotify search',
      `${baseUrl}/search?${params.toString()}`,
      { headers: { authorization: `Bearer ${token}` } },
      policy,
      { ...http, ...(scope?.beforeRequest && { beforeRequest: scope.beforeRequest }) },
    );
    const items = (json as { tracks?: { items?: (RawTrack | null)[] } } | undefined)?.tracks?.items;
    return (items ?? []).filter(
      (item): item is RawTrack => item !== null && SPOTIFY_ID_PATTERN.test(item.id ?? ''),
    );
  }

  return {
    async resolve(query: PlaybackQuery, scope?: ResolveScope): Promise<Resolution> {
      const tolerated = new Set<LinkReason>(query.tolerate ?? []);
      const acceptable = (track: RawTrack) =>
        objections(track, query).every((reason) => tolerated.has(reason));
      try {
        const seen: RawTrack[] = [];
        const attempts = [
          ...query.isrcs.slice(0, 5).map((isrc) => `isrc:${isrc}`),
          `track:"${clean(query.title)}" artist:"${clean(query.artist)}"`,
          `${clean(query.title)} ${clean(query.artist)}`,
        ];
        let rejected = 0;
        for (const q of attempts) {
          let found: RawTrack[];
          try {
            found = await search(q, scope);
          } catch (error) {
            // Una consulta que Spotify rechaza (400/404) no es una caída del servicio: se pasa a
            // la siguiente, así un título problemático no traba la playlist ni los controles.
            if (isRejectedQuery(error)) {
              rejected += 1;
              continue;
            }
            throw error;
          }
          seen.push(...found);
          const match = rank(found.filter(acceptable), query)[0];
          if (match) return { kind: 'available', trackId: match.id as string };
        }
        // Ninguna consulta fue aceptada: no se sabe nada de la canción. Lo decide Mati, sin
        // contarlo como indisponible ni consumir respaldos.
        if (rejected === attempts.length) return { kind: 'ambiguous', reasons: ['provider-error'] };
        const sameArtist = seen
          .map((track) => objections(track, query))
          .filter((reasons) => !reasons.includes('artist-mismatch'));
        if (sameArtist.length === 0) return { kind: 'unavailable', reason: 'not-found' };
        // La misma grabación existe pero no se puede escuchar en el mercado.
        if (
          sameArtist.some(
            (reasons) =>
              reasons.includes('not-playable') &&
              reasons.every((reason) => reason === 'not-playable' || tolerated.has(reason)),
          )
        ) {
          return { kind: 'unavailable', reason: 'not-playable' };
        }
        const closest = [...sameArtist].sort((a, b) => a.length - b.length)[0] ?? [];
        return {
          kind: 'ambiguous',
          reasons: closest.filter((reason) => !tolerated.has(reason)),
        };
      } catch (error) {
        if (
          error instanceof SpotifyRequestBudgetExhaustedError ||
          error instanceof TimeBudgetExhaustedError
        ) {
          throw error;
        }
        const failure = failureOf(error);
        if (!failure) throw error;
        return { kind: 'error', ...failure };
      }
    },
  };
}

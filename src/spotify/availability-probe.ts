/**
 * Comprobación de disponibilidad de una pista en un mercado. Adaptador aparte del cliente de
 * catálogo y de playlists: no reintenta por su cuenta (los reintentos los cuenta y espacia quien
 * lo llama) y lee `Retry-After` de cualquier respuesta 429, también de la del token.
 * Nada de lo que responde Spotify sale de aquí salvo el veredicto.
 */
import { HttpError, readRetryAfter } from '../shared/resilient-fetch.ts';
import { TimeBudgetExhaustedError, type TimeBudget } from '../shared/time-budget.ts';
import type { AccessTokenProvider } from './auth.ts';
import { SPOTIFY_API_URL, SPOTIFY_ID_PATTERN } from './client.ts';
import { SpotifyAuthError, SpotifyRequestBudgetExhaustedError } from './errors.ts';

export type NegativeReason = 'not-found' | 'not-playable';
export type InconclusiveReason = 'timeout' | 'network' | 'server-error' | 'auth' | 'invalid';

export type ProbeResult =
  | { kind: 'ok'; relinked: boolean }
  | { kind: 'negative'; reason: NegativeReason }
  | { kind: 'rate-limited'; retryAfterMs: number }
  | { kind: 'inconclusive'; reason: InconclusiveReason };

interface ProbeBudget {
  budget?: TimeBudget;
  beforeRequest: () => void;
}

export interface AvailabilityProbe {
  check(trackId: string, budget?: ProbeBudget): Promise<ProbeResult>;
}

export const DEFAULT_RETRY_AFTER_MS = 60_000;

export function parseRetryAfter(header: string | null | undefined, now: number): number {
  return readRetryAfter(header, now) ?? DEFAULT_RETRY_AFTER_MS;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export interface SpotifyAvailabilityProbeOptions {
  tokens: AccessTokenProvider;
  fetch?: typeof fetch;
  /** Mercado de referencia de la política: Argentina. */
  market?: string;
  timeoutMs?: number;
  baseUrl?: string;
  now?: () => number;
}

export function createSpotifyAvailabilityProbe({
  tokens,
  fetch: fetchImpl = fetch,
  market = 'AR',
  timeoutMs = 10_000,
  baseUrl = SPOTIFY_API_URL,
  now = Date.now,
}: SpotifyAvailabilityProbeOptions): AvailabilityProbe {
  return {
    async check(trackId, scope) {
      if (!SPOTIFY_ID_PATTERN.test(trackId)) return { kind: 'inconclusive', reason: 'invalid' };
      let token: string;
      try {
        token = await tokens.getAccessToken({ ...scope, singleAttempt: true });
      } catch (error) {
        if (
          error instanceof TimeBudgetExhaustedError ||
          error instanceof SpotifyRequestBudgetExhaustedError
        ) {
          throw error;
        }
        const failure =
          error instanceof SpotifyAuthError
            ? error.http
            : error instanceof HttpError
              ? error
              : undefined;
        if (failure) {
          if (failure.status === 429) {
            return {
              kind: 'rate-limited',
              retryAfterMs: failure.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS,
            };
          }
          if (
            failure.kind === 'server-error' ||
            failure.kind === 'timeout' ||
            failure.kind === 'network'
          ) {
            return { kind: 'inconclusive', reason: failure.kind };
          }
        }
        return { kind: 'inconclusive', reason: 'auth' };
      }
      scope?.budget?.ensure(timeoutMs, 'Spotify availability request');
      scope?.beforeRequest();
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/tracks/${trackId}?market=${market}`, {
          headers: { authorization: `Bearer ${token}` },
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const timedOut = error instanceof Error && error.name === 'TimeoutError';
        return { kind: 'inconclusive', reason: timedOut ? 'timeout' : 'network' };
      }
      if (response.status === 429) {
        return {
          kind: 'rate-limited',
          retryAfterMs: parseRetryAfter(response.headers.get('retry-after'), now()),
        };
      }
      if (response.status === 404) return { kind: 'negative', reason: 'not-found' };
      if (response.status === 401 || response.status === 403) {
        return { kind: 'inconclusive', reason: 'auth' };
      }
      if (response.status >= 500) return { kind: 'inconclusive', reason: 'server-error' };
      if (response.status !== 200) return { kind: 'inconclusive', reason: 'invalid' };
      let body: unknown;
      try {
        body = JSON.parse(await response.text()) as unknown;
      } catch {
        return { kind: 'inconclusive', reason: 'invalid' };
      }
      if (!isRecord(body) || typeof body.is_playable !== 'boolean') {
        // Con `market` Spotify informa `is_playable`; sin él no se puede concluir.
        return { kind: 'inconclusive', reason: 'invalid' };
      }
      if (!body.is_playable) return { kind: 'negative', reason: 'not-playable' };
      // Una pista reenlazada (`linked_from`) se reproduce igual: el enlace guardado sigue sirviendo.
      const relinked = isRecord(body.linked_from) || body.id !== trackId;
      return { kind: 'ok', relinked };
    },
  };
}

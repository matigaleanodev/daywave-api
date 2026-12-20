/**
 * Caché temporal en memoria de resoluciones de reproducción, solo para la API pública.
 *
 * Respaldo contractual: los Developer Terms de Spotify (8/12/2026) permiten la caché local de
 * metadatos «solo en la medida estrictamente necesaria para mejorar el rendimiento» (IV.3(2)(a)) y
 * el almacenamiento temporal imprescindible para la operación inmediata, borrándolo al terminar
 * (IV.3(1)(a)). Por eso esta caché:
 *
 * - vive solo en la memoria de la instancia (se pierde con ella) y nunca se escribe en disco,
 *   DynamoDB, logs, colas ni encabezados de caché compartida;
 * - tiene un vencimiento corto y un máximo de entradas, y borra lo vencido al consultarlo;
 * - no guarda fallas técnicas (se reintentan), salvo el bloqueo por límite de solicitudes, que
 *   solo recuerda hasta cuándo esperar.
 */
import { SpotifyRequestBudgetExhaustedError } from '../spotify/errors.ts';
import type { PlaybackQuery, PlaybackResolver, Resolution, ResolveScope } from './playback.ts';

/**
 * Vigencia de una resolución disponible: 10 minutos. Es el mínimo que sigue evitando una búsqueda
 * en Spotify por cada vista o ráfaga de visitas de la edición del día (IV.3(2)(a): caché solo en la
 * medida estrictamente necesaria para el rendimiento; IV.3(1)(a): borrado pronto). Subirlo exige
 * revisar ese respaldo.
 */
export const AVAILABLE_TTL_MS = 10 * 60_000;
/**
 * Vigencia de un veredicto negativo (sin coincidencia, no reproducible o ambiguo): 2 minutos. Solo
 * frena reintentos en ráfaga contra Spotify y deja que una pista que vuelve se recupere enseguida.
 */
export const NEGATIVE_TTL_MS = 2 * 60_000;
export const MAX_ENTRIES = 500;
/** Solicitudes a Spotify por minuto y por instancia como máximo. */
export const MAX_REQUESTS_PER_MINUTE = 60;
const DEFAULT_BLOCK_MS = 60_000;

interface Entry {
  resolution: Resolution;
  expiresAt: number;
}

export interface CachedResolver {
  /** `key` es un identificador propio (fecha, extraordinaria o grabación), nunca uno de Spotify. */
  resolve(key: string, query: PlaybackQuery): Promise<Resolution>;
  /** Solo para pruebas: cantidad de entradas vigentes. */
  size(): number;
}

export function createCachedResolver({
  resolver,
  now = Date.now,
  maxEntries = MAX_ENTRIES,
  maxRequestsPerMinute = MAX_REQUESTS_PER_MINUTE,
}: {
  resolver: PlaybackResolver;
  now?: () => number;
  maxEntries?: number;
  maxRequestsPerMinute?: number;
}): CachedResolver {
  const entries = new Map<string, Entry>();
  const inFlight = new Map<string, Promise<Resolution>>();
  let blockedUntil = 0;
  let window = { startedAt: 0, requests: 0 };

  const sweep = () => {
    const at = now();
    for (const [key, entry] of entries) if (entry.expiresAt <= at) entries.delete(key);
  };

  // Hereda del corte por presupuesto: así atraviesa también el pedido del token sin
  // convertirse en una falla de credenciales.
  class RequestRateExceeded extends SpotifyRequestBudgetExhaustedError {}

  const scope: ResolveScope = {
    beforeRequest: () => {
      const at = now();
      if (at - window.startedAt >= 60_000) window = { startedAt: at, requests: 0 };
      if (window.requests >= maxRequestsPerMinute) throw new RequestRateExceeded();
      window.requests += 1;
    },
  };

  async function load(key: string, query: PlaybackQuery): Promise<Resolution> {
    let resolution: Resolution;
    try {
      resolution = await resolver.resolve(query, scope);
    } catch (error) {
      if (error instanceof RequestRateExceeded) return { kind: 'error', error: 'rate-limited' };
      throw error;
    }
    if (resolution.kind === 'error') {
      if (resolution.error === 'rate-limited') {
        blockedUntil = Math.max(
          blockedUntil,
          now() + (resolution.retryAfterMs ?? DEFAULT_BLOCK_MS),
        );
      }
      return resolution;
    }
    const ttl = resolution.kind === 'available' ? AVAILABLE_TTL_MS : NEGATIVE_TTL_MS;
    entries.delete(key);
    entries.set(key, { resolution, expiresAt: now() + ttl });
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    return resolution;
  }

  return {
    async resolve(key, query) {
      sweep();
      const cached = entries.get(key);
      if (cached) return cached.resolution;
      if (blockedUntil > now()) {
        return { kind: 'error', error: 'rate-limited', retryAfterMs: blockedUntil - now() };
      }
      const pending = inFlight.get(key);
      if (pending) return pending;
      const promise = load(key, query).finally(() => inFlight.delete(key));
      inFlight.set(key, promise);
      return promise;
    },
    size: () => {
      sweep();
      return entries.size;
    },
  };
}

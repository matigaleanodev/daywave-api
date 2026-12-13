import { createSourceHttp } from '../../catalog/sources/http.ts';
import { createMusicBrainz } from '../../catalog/sources/musicbrainz.ts';
import { createWikidata } from '../../catalog/sources/wikidata.ts';
import type { HttpPolicy } from '../../shared/resilient-fetch.ts';
import type { CollectorSources } from './probe.ts';

/** Un intento corto y un reintento: dentro del tick no se espera un `Retry-After` largo. */
const TICK_POLICY: HttpPolicy = {
  timeoutMs: 8_000,
  maxRetries: 1,
  baseDelayMs: 1_000,
  maxDelayMs: 2_000,
  maxRetryAfterMs: 0,
};

/**
 * Clientes de la sesión 05 para la recopilación dentro de la Lambda editorial: solo los
 * proveedores canónicos, sin caché en disco ni token, identificados con `DAYWAVE_CONTACT`.
 * Vencido `deadlineMs`, cada pedido falla sin salir: el objetivo queda no disponible y se
 * reintenta más tarde, en vez de agotar la invocación.
 */
export function createCollectorSources(
  contact: string,
  deadlineMs: number,
  {
    fetch: fetchImpl = fetch,
    now = Date.now,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: {
    fetch?: typeof fetch;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): CollectorSources {
  const expired = () => now() >= deadlineMs;
  const http = createSourceHttp({
    userAgent: `daywave-api ( ${contact} )`,
    policy: TICK_POLICY,
    now,
    fetch: (url, init) =>
      expired() ? Promise.reject(new Error('source budget exhausted')) : fetchImpl(url, init),
    sleep: (ms) => (expired() ? Promise.resolve() : sleep(Math.min(ms, deadlineMs - now()))),
  });
  return { musicbrainz: createMusicBrainz(http), wikidata: createWikidata(http) };
}

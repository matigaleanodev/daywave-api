import type { HttpPolicy } from '../shared/resilient-fetch.ts';
import { createResolver, type Resolver } from './resolve.ts';
import { createSourceHttp } from './sources/http.ts';
import { createListenBrainz } from './sources/listenbrainz.ts';
import { createMusicBrainz } from './sources/musicbrainz.ts';
import { createWikidata } from './sources/wikidata.ts';

/**
 * Tiempo de fuentes dentro de la Lambda admin (25 s): con un pedido de 4 s en curso al vencer,
 * quedan unos 5 s para la transacción.
 */
export const SOURCE_BUDGET_MS = 16_000;
/** Páginas de 100 grabaciones: una canción conocida tiene cientos y la CLI recorre hasta 10. */
export const API_RECORDING_PAGES = 3;

/** Un intento corto y un reintento: dentro de una solicitud HTTP no se espera un `Retry-After`. */
const BOUNDED_POLICY: HttpPolicy = {
  timeoutMs: 4_000,
  maxRetries: 1,
  baseDelayMs: 500,
  maxDelayMs: 1_000,
  maxRetryAfterMs: 0,
};

/**
 * Resolutor del catálogo para la API: solo los proveedores canónicos fijos, sin caché en disco ni
 * token, con un presupuesto por consulta. Vencido el presupuesto, cada pedido falla sin esperar:
 * el resultado queda con fallos registrados en vez de agotar la Lambda.
 */
export function createBoundedResolver(
  contact: string,
  {
    fetch: fetchImpl = fetch,
    now = Date.now,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    budgetMs = SOURCE_BUDGET_MS,
  }: {
    fetch?: typeof fetch;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    budgetMs?: number;
  } = {},
): Resolver {
  return (input) => {
    const deadline = now() + budgetMs;
    const expired = () => now() >= deadline;
    const http = createSourceHttp({
      userAgent: `daywave-api ( ${contact} )`,
      policy: BOUNDED_POLICY,
      now,
      fetch: (url, init) =>
        expired() ? Promise.reject(new Error('source budget exhausted')) : fetchImpl(url, init),
      sleep: (ms) => (expired() ? Promise.resolve() : sleep(Math.min(ms, deadline - now()))),
    });
    return createResolver({
      musicbrainz: createMusicBrainz(http, { maxPages: API_RECORDING_PAGES }),
      listenbrainz: createListenBrainz(http),
      wikidata: createWikidata(http),
    })(input);
  };
}

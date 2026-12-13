import { createSourceHttp, createSourceHttpState } from '../../catalog/sources/http.ts';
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

/** Un intento con menos tiempo que esto antes del plazo no se empieza: no daría una respuesta. */
export const MIN_ATTEMPT_MS = 1_000;

export interface CollectorSourceOptions {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Fuentes de un tick (o de un pedido administrativo): un cliente por plazo, una cola por host. */
export interface CollectorSourcePool {
  until(deadlineMs: number): CollectorSources;
}

const budgetExhausted = () => new Error('source budget exhausted');

/**
 * Clientes de la sesión 05 para la recopilación y la reverificación: solo los proveedores
 * canónicos, sin caché en disco ni token, identificados con `DAYWAVE_CONTACT`. Todas las fuentes
 * que da `until` comparten la cola por host y los bloqueos, así que dos chequeos seguidos del mismo
 * tick respetan el intervalo de MusicBrainz y de Wikidata aunque tengan plazos distintos.
 *
 * Garantía de plazo: ninguna llamada de unas fuentes vuelve después de su `deadlineMs` (más lo
 * que tarde en dispararse un temporizador). Cada intento se acota a lo que queda (y al timeout de
 * la política), aunque el proveedor no escuche la cancelación; un intento o una espera que no
 * entran antes del plazo no se empiezan, y desde ahí esas fuentes fallan sin pedir.
 */
export function createCollectorSourcePool(
  contact: string,
  {
    fetch: fetchImpl = fetch,
    now = Date.now,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: CollectorSourceOptions = {},
): CollectorSourcePool {
  const state = createSourceHttpState();
  const userAgent = `daywave-api ( ${contact} )`;
  return {
    until(deadlineMs) {
      /** Se cortó una espera que no entraba: ningún pedido más de estas fuentes sale. */
      let cut = false;
      const left = () => deadlineMs - now();
      const exhausted = () => cut || left() < MIN_ATTEMPT_MS;

      const attempt: typeof fetch = async (input, init) => {
        const limit = Math.min(TICK_POLICY.timeoutMs, left());
        if (cut || limit < MIN_ATTEMPT_MS) throw budgetExhausted();
        const controller = new AbortController();
        const expired = new Promise<never>((_, reject) => {
          controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
            once: true,
          });
        });
        expired.catch(() => {});
        const timer = setTimeout(
          () => controller.abort(new DOMException('Source deadline reached', 'TimeoutError')),
          limit,
        );
        const done = () => clearTimeout(timer);
        const signal = init?.signal
          ? AbortSignal.any([init.signal, controller.signal])
          : controller.signal;
        try {
          // La carrera corta aunque el proveedor (o un fetch falso) ignore la señal.
          const response = await Promise.race([fetchImpl(input, { ...init, signal }), expired]);
          const read = response.text.bind(response);
          // El cuerpo también entra en el mismo límite que el intento.
          return Object.assign(response, {
            text: () => Promise.race([read(), expired]).finally(done),
          });
        } catch (error) {
          done();
          throw error;
        }
      };

      const http = createSourceHttp({
        userAgent,
        policy: TICK_POLICY,
        now,
        state,
        fetch: attempt,
        // La cola por host y los reintentos esperan solo si después entra un intento útil.
        sleep: (ms) => {
          if (ms <= 0 || cut) return Promise.resolve();
          if (ms + MIN_ATTEMPT_MS > left()) {
            cut = true;
            return Promise.resolve();
          }
          return sleep(ms);
        },
      });
      return { musicbrainz: createMusicBrainz(http), wikidata: createWikidata(http), exhausted };
    },
  };
}

/**
 * Fuentes con un solo plazo y su propia cola por host (la API administrativa). Dentro del tick,
 * usar `createCollectorSourcePool` para que los chequeos compartan la cola.
 */
export function createCollectorSources(
  contact: string,
  deadlineMs: number,
  options: CollectorSourceOptions = {},
): CollectorSources {
  return createCollectorSourcePool(contact, options).until(deadlineMs);
}

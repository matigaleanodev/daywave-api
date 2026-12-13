import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { HttpError, requestJson, type HttpPolicy } from '../../shared/resilient-fetch.ts';

/** Resultado de consultar una fuente: dato, ausencia o fallo técnico nunca se confunden. */
export type SourceResult<T> =
  | { status: 'ok'; data: T; url: string; retrievedAt: string }
  | { status: 'missing'; url: string; retrievedAt: string }
  | { status: 'error'; url: string; error: string };

export interface RequestStats {
  host: string;
  requests: number;
  cacheHits: number;
  retries: number;
  failures: number;
}

export interface SourceHttpOptions {
  /** Identifica a la aplicación ante los proveedores (MusicBrainz lo exige). */
  userAgent: string;
  listenBrainzToken?: string | undefined;
  cacheDir?: string | undefined;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  policy?: HttpPolicy;
  /** Cola por host y bloqueos compartidos con otros clientes (por defecto, propios). */
  state?: SourceHttpState;
}

/**
 * Turnos por host y proveedores bloqueados. Varios clientes que comparten este estado (por
 * ejemplo, uno por plazo dentro de un mismo tick) respetan juntos el intervalo de cada proveedor.
 */
export interface SourceHttpState {
  nextAt: Map<string, number>;
  blocked: Set<string>;
}

export const createSourceHttpState = (): SourceHttpState => ({
  nextAt: new Map(),
  blocked: new Set(),
});

const INTERVAL_MS: Record<string, number> = {
  'musicbrainz.org': 1100,
  'api.listenbrainz.org': 1000,
  'query.wikidata.org': 1000,
};

export const SOURCE_POLICY: HttpPolicy = {
  timeoutMs: 30_000,
  maxRetries: 5,
  baseDelayMs: 2_000,
  maxDelayMs: 30_000,
  maxRetryAfterMs: 60_000,
};

interface CacheEntry {
  json: unknown;
  missing: boolean;
  retrievedAt: string;
}

export interface SourceHttp {
  get<T>(url: string): Promise<SourceResult<T>>;
  post<T>(url: string, body: unknown): Promise<SourceResult<T>>;
  stats(): RequestStats[];
}

/**
 * GET/POST JSON con límite por proveedor, reintentos acotados y caché en disco (hace reanudable una
 * importación). Si un proveedor responde con un bloqueo o una verificación anti-bots, no se
 * insiste ni se esquiva: el resto de la corrida lo trata como inaccesible.
 */
export function createSourceHttp({
  userAgent,
  listenBrainzToken,
  cacheDir,
  fetch: fetchImpl = fetch,
  sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  policy = SOURCE_POLICY,
  state = createSourceHttpState(),
}: SourceHttpOptions): SourceHttp {
  const { nextAt, blocked } = state;
  const stats = new Map<string, RequestStats>();
  const statsOf = (host: string) => {
    let entry = stats.get(host);
    if (!entry) {
      entry = { host, requests: 0, cacheHits: 0, retries: 0, failures: 0 };
      stats.set(host, entry);
    }
    return entry;
  };

  async function send<T>(
    method: 'GET' | 'POST',
    url: string,
    body?: string,
  ): Promise<SourceResult<T>> {
    const host = new URL(url).host;
    const counters = statsOf(host);
    const file =
      cacheDir &&
      path.join(
        cacheDir,
        `${createHash('sha256').update(`${method} ${url} ${body}`).digest('hex')}.json`,
      );
    const wrap = (entry: CacheEntry): SourceResult<T> =>
      entry.missing
        ? { status: 'missing', url, retrievedAt: entry.retrievedAt }
        : { status: 'ok', data: entry.json as T, url, retrievedAt: entry.retrievedAt };
    if (file) {
      try {
        const cached = JSON.parse(await readFile(file, 'utf8')) as CacheEntry;
        counters.cacheHits += 1;
        return wrap(cached);
      } catch {
        /* sin caché */
      }
    }
    if (blocked.has(host)) {
      return { status: 'error', url, error: 'blocked: el proveedor rechazó solicitudes antes' };
    }

    let attempts = 0;
    const throttled: typeof fetch = async (input, init) => {
      // El turno se reserva antes de esperar: dos pedidos simultáneos no salen juntos.
      const at = Math.max(now(), nextAt.get(host) ?? 0);
      nextAt.set(host, at + (INTERVAL_MS[host] ?? 1000));
      const wait = at - now();
      if (wait > 0) await sleep(wait);
      counters.requests += 1;
      if (attempts > 0) counters.retries += 1;
      attempts += 1;
      return fetchImpl(input, init);
    };
    const headers: Record<string, string> = {
      'user-agent': userAgent,
      accept:
        host === 'query.wikidata.org' ? 'application/sparql-results+json' : 'application/json',
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...(host === 'api.listenbrainz.org' &&
        listenBrainzToken && { authorization: `Token ${listenBrainzToken}` }),
    };

    let entry: CacheEntry;
    try {
      const { json } = await requestJson(
        `${method} ${host}`,
        url,
        { method, headers, ...(body !== undefined && { body }) },
        policy,
        { fetch: throttled, sleep },
      );
      entry = {
        json,
        missing: json === undefined,
        retrievedAt: new Date(now()).toISOString(),
      };
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      if (error.status === 404) {
        entry = { json: null, missing: true, retrievedAt: new Date(now()).toISOString() };
      } else {
        counters.failures += 1;
        // Un 200 que no es JSON o un 403 son la forma de un desafío anti-bots.
        if (error.kind === 'invalid-json' || error.status === 403) blocked.add(host);
        return { status: 'error', url, error: error.message };
      }
    }
    if (file) {
      await mkdir(cacheDir as string, { recursive: true });
      await writeFile(file, JSON.stringify(entry));
    }
    return wrap(entry);
  }

  return {
    get: (url) => send('GET', url),
    post: (url, body) => send('POST', url, JSON.stringify(body)),
    stats: () => [...stats.values()],
  };
}

export const mapResult = <T, U>(
  result: SourceResult<T>,
  map: (data: T) => U | undefined,
): SourceResult<U> => {
  if (result.status !== 'ok') return result;
  const data = map(result.data);
  return data === undefined
    ? { status: 'missing', url: result.url, retrievedAt: result.retrievedAt }
    : { ...result, data };
};

import { createHmac } from 'node:crypto';
import { toProviderDiagnostic } from '../provider-diagnostic.ts';

/**
 * Cliente mínimo de Graph API (graph.facebook.com, Facebook Login). Sirve a Instagram y a la
 * página de Facebook con el mismo token. Envía el token en `Authorization` (nunca en la URL),
 * los POST como formulario, no sigue redirecciones y clasifica los errores de Graph según la
 * documentación de Meta (manejo de errores, límites de tasa y códigos de Instagram).
 */

export const GRAPH_API_VERSION = 'v26.0';
const GRAPH_ORIGIN = 'https://graph.facebook.com';

export type MetaFailure =
  /** Token inválido o vencido, permiso faltante o cuenta inesperada. */
  | 'AUTH'
  /** Límite de llamadas de la app, del usuario o de BUC (páginas o Instagram). */
  | 'RATE_LIMIT'
  /** Cupo de publicaciones de Instagram en 24 h. */
  | 'PUBLISH_LIMIT'
  /** Falla temporal con certeza de que no se publicó nada. */
  | 'TRANSIENT'
  /** Meta no pudo descargar o aceptar la imagen. */
  | 'MEDIA'
  /** Cuenta restringida o acción bloqueada por políticas. */
  | 'RESTRICTED'
  /** Contenido idéntico publicado hace poco (código 506): puede existir una publicación previa. */
  | 'DUPLICATE'
  /** Rechazo definitivo de la solicitud (parámetros). */
  | 'REJECTED'
  /** No hay tiempo suficiente para empezar la solicitud. */
  | 'DEADLINE'
  /** No se sabe si la publicación ocurrió: hay que reconciliar. */
  | 'AMBIGUOUS';

export class MetaRequestError extends Error {
  readonly reason: MetaFailure;
  /** true: hay certeza de que esta solicitud no publicó nada. */
  readonly beforeWrite: boolean;
  readonly operation: string | undefined;
  readonly status: number | undefined;
  readonly code: number | undefined;
  readonly subcode: number | undefined;
  readonly fbtraceId: string | undefined;
  /** Tipo y mensaje de Meta ya sanitizados (sin credenciales ni URLs). */
  readonly type: string | undefined;
  readonly providerMessage: string | undefined;
  readonly retryAfterMs: number | undefined;
  /** Contenedor de Instagram ya creado cuando la falla ocurre al publicar. */
  containerId: string | undefined;

  constructor(
    reason: MetaFailure,
    beforeWrite: boolean,
    details: {
      operation?: string;
      status?: number;
      code?: number;
      subcode?: number;
      fbtraceId?: string;
      type?: string;
      providerMessage?: string;
      retryAfterMs?: number;
      containerId?: string;
    } = {},
  ) {
    const codes = [details.code, details.subcode].filter((value) => value !== undefined).join('/');
    super(
      `Meta ${details.operation ?? 'request'} failed: ${reason}` +
        (details.status ? ` (HTTP ${details.status}${codes ? `, code ${codes}` : ''})` : ''),
    );
    this.name = 'MetaRequestError';
    this.reason = reason;
    this.beforeWrite = beforeWrite;
    this.operation = details.operation;
    this.status = details.status;
    this.code = details.code;
    this.subcode = details.subcode;
    this.fbtraceId = details.fbtraceId;
    this.type = details.type;
    this.providerMessage = details.providerMessage;
    this.retryAfterMs = details.retryAfterMs;
    this.containerId = details.containerId;
  }
}

export interface GraphClientOptions {
  accessToken: string;
  /** Con "Require App Secret" activo en la app, Meta exige appsecret_proof en cada llamada. */
  appSecret?: string;
  version?: string;
  fetch?: typeof fetch;
  now?: () => number;
  requestTimeoutMs?: number;
}

export interface GraphRequestOptions {
  /** La solicitud puede crear una publicación visible: sus fallas sin respuesta son ambiguas. */
  publishing?: boolean;
  /**
   * Epoch en ms: último instante para empezar la solicitud (contrato de `SocialChannelClient`).
   * Una solicitud ya iniciada no se corta por el plazo, para no volver ambiguo un envío.
   */
  deadline?: number;
}

type GraphErrorBody = {
  code?: unknown;
  error_subcode?: unknown;
  is_transient?: unknown;
  fbtrace_id?: unknown;
  message?: unknown;
  type?: unknown;
};

const RATE_LIMIT_CODES = new Set([4, 17, 32, 341, 613, 80001, 80002]);
const MEDIA_CODES = new Set([324, 9004, 36000, 36001, 36003]);
const MEDIA_SUBCODES = new Set([2207003, 2207004, 2207005, 2207009, 2207052]);
const TRANSIENT_SUBCODES = new Set([2207006, 2207008, 2207020, 2207027, 2207032, 2207053]);
const MIN_REQUEST_MS = 1_000;

const asNumber = (value: unknown) => (typeof value === 'number' ? value : undefined);

function classify(error: GraphErrorBody): MetaFailure {
  const code = asNumber(error.code);
  const subcode = asNumber(error.error_subcode);
  if (subcode === 2207042) return 'PUBLISH_LIMIT';
  if (subcode === 2207050 || subcode === 2207051 || code === 368) return 'RESTRICTED';
  if (code === 506) return 'DUPLICATE';
  if (code !== undefined && RATE_LIMIT_CODES.has(code)) return 'RATE_LIMIT';
  if (
    code === 190 ||
    code === 102 ||
    code === 10 ||
    code === 3 ||
    (code !== undefined && code >= 200 && code <= 299)
  ) {
    return 'AUTH';
  }
  if ((code !== undefined && MEDIA_CODES.has(code)) || (subcode && MEDIA_SUBCODES.has(subcode))) {
    return 'MEDIA';
  }
  if (
    error.is_transient === true ||
    code === 1 ||
    code === 2 ||
    code === 9007 ||
    (subcode !== undefined && TRANSIENT_SUBCODES.has(subcode))
  ) {
    return 'TRANSIENT';
  }
  return 'REJECTED';
}

/** Minutos de `estimated_time_to_regain_access` del encabezado BUC o de la app, en ms. */
function readRegainAccess(headers: Headers): number | undefined {
  let minutes: number | undefined;
  for (const name of ['x-business-use-case-usage', 'x-app-usage']) {
    const raw = headers.get(name);
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      const entries = Object.values(parsed && typeof parsed === 'object' ? parsed : {}).flat();
      for (const entry of [parsed, ...entries]) {
        const value = (entry as { estimated_time_to_regain_access?: unknown } | null)
          ?.estimated_time_to_regain_access;
        if (typeof value === 'number' && value > 0) minutes = Math.max(minutes ?? 0, value);
      }
    } catch {
      // Encabezado ilegible: se ignora, el error igual se informa.
    }
  }
  return minutes === undefined ? undefined : minutes * 60_000;
}

export function createGraphClient(options: GraphClientOptions) {
  const version = options.version ?? GRAPH_API_VERSION;
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.requestTimeoutMs ?? 10_000;
  const proof =
    options.appSecret === undefined
      ? undefined
      : createHmac('sha256', options.appSecret).update(options.accessToken).digest('hex');

  async function send(
    method: 'GET' | 'POST',
    url: URL,
    operation: string,
    body: URLSearchParams | undefined,
    { publishing = false, deadline = Infinity }: GraphRequestOptions,
  ): Promise<Record<string, unknown>> {
    const remaining = deadline - now();
    if (remaining < MIN_REQUEST_MS) {
      throw new MetaRequestError('DEADLINE', true, { operation });
    }
    if (proof) (body ?? url.searchParams).set('appsecret_proof', proof);
    const unknownOutcome = (status?: number) =>
      new MetaRequestError(publishing ? 'AMBIGUOUS' : 'TRANSIENT', !publishing, {
        operation,
        ...(status !== undefined && { status }),
      });

    let response: Response;
    try {
      response = await fetcher(url, {
        method,
        headers: {
          Authorization: `Bearer ${options.accessToken}`,
          ...(body && { 'Content-Type': 'application/x-www-form-urlencoded' }),
        },
        ...(body && { body }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw unknownOutcome();
    }
    const parsed: unknown = await response.json().catch(() => undefined);
    const json =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    const error =
      json?.error && typeof json.error === 'object' ? (json.error as GraphErrorBody) : undefined;

    if (response.ok && json && !error) return json;
    const code = asNumber(error?.code);
    // 1 y 2 son fallas desconocidas o de servicio de Meta: en una publicación no hay certeza.
    if (!error || response.status >= 500 || (publishing && (code === 1 || code === 2))) {
      throw unknownOutcome(response.status);
    }

    const reason = classify(error);
    const retryAfterMs = reason === 'RATE_LIMIT' ? readRegainAccess(response.headers) : undefined;
    const subcode = asNumber(error.error_subcode);
    const diagnostic = toProviderDiagnostic({ type: error.type, message: error.message });
    throw new MetaRequestError(reason, reason !== 'DUPLICATE', {
      operation,
      status: response.status,
      ...(code !== undefined && { code }),
      ...(subcode !== undefined && { subcode }),
      ...(typeof error.fbtrace_id === 'string' && { fbtraceId: error.fbtrace_id }),
      ...(diagnostic?.type !== undefined && { type: diagnostic.type }),
      ...(diagnostic?.message !== undefined && { providerMessage: diagnostic.message }),
      ...(retryAfterMs !== undefined && { retryAfterMs }),
    });
  }

  const endpoint = (path: string) => new URL(`${GRAPH_ORIGIN}/${version}/${path}`);
  const operationName = (method: string, path: string) =>
    `${method} ${path.replace(/\d{6,}(_\d+)?/g, '{id}')}`;

  return {
    version,
    now,
    get(path: string, query: Record<string, string> = {}, request: GraphRequestOptions = {}) {
      const url = endpoint(path);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      return send('GET', url, operationName('GET', path), undefined, request);
    },
    post(path: string, form: Record<string, string>, request: GraphRequestOptions = {}) {
      return send(
        'POST',
        endpoint(path),
        operationName('POST', path),
        new URLSearchParams(form),
        request,
      );
    },
    /**
     * Sigue `paging.next` solo si apunta al mismo recurso de Graph; descarta cualquier token o
     * prueba que traiga la URL y vuelve a firmar con los propios.
     */
    async getNext(next: string, path: string, request: GraphRequestOptions = {}) {
      let url: URL;
      try {
        url = new URL(next);
      } catch {
        throw new MetaRequestError('AMBIGUOUS', true, { operation: operationName('GET', path) });
      }
      if (url.origin !== GRAPH_ORIGIN || url.pathname !== `/${version}/${path}`) {
        throw new MetaRequestError('AMBIGUOUS', true, { operation: operationName('GET', path) });
      }
      url.searchParams.delete('access_token');
      url.searchParams.delete('appsecret_proof');
      return send('GET', url, operationName('GET', path), undefined, request);
    },
  };
}

export type GraphClient = ReturnType<typeof createGraphClient>;

/**
 * Cliente de la Threads API para la distribución de Daywave.
 *
 * Flujo documentado por Meta (https://developers.facebook.com/documentation/threads/posts):
 * 1. `POST /{user-id}/threads` con `media_type=IMAGE`, `image_url`, `text` y `alt_text` crea un
 *    contenedor. No es visible y vence a las 24 horas si no se publica.
 * 2. `GET /{container-id}?fields=status,error_message` hasta `FINISHED` (Meta sugiere esperar en
 *    promedio unos 30 segundos; `ERROR` y `EXPIRED` no se publican).
 * 3. `POST /{user-id}/threads_publish` con `creation_id` hace visible la publicación: es el único
 *    paso que escribe, nunca se reenvía y, si su resultado es ambiguo, se consulta el contenedor
 *    (`PUBLISHED`) y la lista propia antes de devolver `AMBIGUOUS`.
 *
 * Límites (overview y troubleshooting): 500 caracteres con los emojis contados por sus bytes
 * UTF-8, hasta 5 enlaces distintos (`THREADS_API__LINK_LIMIT_EXCEEDED`), texto alternativo de
 * hasta 1000 caracteres, JPEG o PNG de hasta 8 MB en una URL pública y 250 publicaciones por API
 * cada 24 horas (`GET /{user-id}/threads_publishing_limit`).
 *
 * El token va en el cuerpo de las escrituras y en la query de las lecturas (como lo documenta
 * Meta); ningún error ni mensaje incluye la URL, la query ni el token.
 */
import { classifyMetaError, parseMetaError, type MetaErrorDetail } from '../meta-error.ts';
import { toProviderDiagnostic, type ProviderDiagnostic } from '../provider-diagnostic.ts';
import {
  SocialRequestError,
  type PublishedSocialPost,
  type SocialChannelClient,
  type SocialFailure,
  type SocialPost,
} from '../types.ts';

/** Meta acepta graph.threads.com y graph.threads.net; los ejemplos vigentes usan .com. */
export const THREADS_API_ORIGIN = 'https://graph.threads.com';
export const THREADS_API_VERSION = 'v1.0';
export const THREADS_TEXT_LIMIT = 500;
export const THREADS_LINK_LIMIT = 5;
export const THREADS_ALT_TEXT_LIMIT = 1000;
/** `since` no puede ser anterior a este instante (5 de julio de 2023). */
const THREADS_EARLIEST_SINCE = 1_688_540_400;

export interface ThreadsCredentials {
  accessToken: string;
  /** ID numérico del perfil de Threads de Daywave. */
  userId: string;
  /** Usuario esperado; se compara sin distinguir mayúsculas. */
  username: string;
}

export interface ThreadsClientOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  requestTimeoutMs?: number;
  /** Espera antes de la primera consulta de estado del contenedor. */
  firstPollDelayMs?: number;
  pollIntervalMs?: number;
  /** Reintentos de una lectura ante corte de red o error transitorio. */
  readRetries?: number;
  /** Tope de páginas al buscar una publicación propia (100 por página). */
  maxListPages?: number;
}

export interface ThreadsPostDetails {
  id: string;
  text?: string;
  permalink?: string;
  timestamp?: string;
  mediaType?: string;
  linkAttachmentUrl?: string;
}

export interface ThreadsClient extends SocialChannelClient {
  readonly channel: 'threads';
  /**
   * Solo lectura: identidad de la cuenta oficial y, si `debug_token` responde, vencimiento del
   * token y permisos otorgados. Un fallo de `debug_token` no oculta la identidad.
   */
  check(): Promise<{
    accountId: string;
    username?: string;
    tokenExpiresAt?: string;
    permissions?: string[];
  }>;
  verifyIdentity(): Promise<{ id: string; username: string }>;
  publishingQuota(): Promise<{ used: number; total: number; windowSeconds: number }>;
  getPost(postId: string): Promise<ThreadsPostDetails>;
  /** Requiere el permiso `threads_delete`; pensado para limpiar pruebas de prelanzamiento. */
  deletePost(postId: string): Promise<void>;
  /**
   * `th_refresh_token`: el token de larga duración dura 60 días y se puede renovar si tiene al
   * menos 24 horas y no venció. Devuelve el token nuevo; guardarlo es responsabilidad de quien
   * llama (nunca registrarlo).
   */
  refreshAccessToken(): Promise<{ accessToken: string; expiresInSeconds: number }>;
}

type CallFailureKind = 'NETWORK' | 'INVALID_RESPONSE' | ReturnType<typeof classifyMetaError>;

/** Falla interna de una llamada; se traduce a `SocialRequestError` según el paso. */
class CallFailure extends Error {
  readonly kind: CallFailureKind;
  readonly status: number | undefined;
  readonly detail: MetaErrorDetail | undefined;
  readonly retryAt: number | undefined;

  /** Código, subcódigo y mensaje de Meta sanitizados, si respondió con un error de Graph. */
  get diagnostic(): ProviderDiagnostic | undefined {
    return this.detail && toProviderDiagnostic({ ...this.detail });
  }

  constructor(
    kind: CallFailureKind,
    options: { status?: number; detail?: MetaErrorDetail; retryAt?: number } = {},
  ) {
    super(`Threads call failed: ${kind}`);
    this.kind = kind;
    this.status = options.status;
    this.detail = options.detail;
    this.retryAt = options.retryAt;
  }
}

const NUMERIC_ID = /^\d+$/;
const EMOJI_LIKE = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u200d|\ufe0f|\u20e3/u;

/** Longitud según Threads: cada emoji (y sus modificadores) cuenta sus bytes UTF-8. */
export function countThreadsTextLength(text: string): number {
  let total = 0;
  for (const char of text) {
    total += EMOJI_LIKE.test(char) ? Buffer.byteLength(char, 'utf8') : 1;
  }
  return total;
}

const uniqueLinks = (text: string) => new Set(text.match(/https?:\/\/[^\s]+/giu) ?? []).size;

/** Coincidencia exacta del enlace: no acepta otro enlace que solo empiece igual. */
function containsLink(text: string, link: string): boolean {
  let from = 0;
  for (;;) {
    const index = text.indexOf(link, from);
    if (index < 0) return false;
    const next = text[index + link.length];
    if (next === undefined || /[\s)\]}>"'.,;!?]/u.test(next)) {
      // Un punto final de oración no forma parte del enlace salvo que siga otro carácter de URL.
      if (next !== '.' || !/[\w/-]/u.test(text[index + link.length + 1] ?? '')) return true;
    }
    from = index + 1;
  }
}

function validatePost(post: SocialPost): void {
  const reject = () => {
    throw new SocialRequestError('REJECTED', { beforeWrite: true });
  };
  if (post.text.trim() === '' || countThreadsTextLength(post.text) > THREADS_TEXT_LIMIT) reject();
  if (uniqueLinks(post.text) > THREADS_LINK_LIMIT) reject();
  if (post.image.alt.trim() === '' || [...post.image.alt].length > THREADS_ALT_TEXT_LIMIT) reject();
  let url: URL;
  try {
    url = new URL(post.image.url);
  } catch {
    return reject();
  }
  if (url.protocol !== 'https:') reject();
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createThreadsClient(
  credentials: ThreadsCredentials,
  {
    fetch: fetchImpl = fetch,
    sleep = defaultSleep,
    now = Date.now,
    requestTimeoutMs = 10_000,
    firstPollDelayMs = 3_000,
    pollIntervalMs = 3_000,
    readRetries = 2,
    maxListPages = 20,
  }: ThreadsClientOptions = {},
): ThreadsClient {
  const versioned = (path: string) => `/${THREADS_API_VERSION}/${path}`;

  async function attempt(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    params: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const url = new URL(path, THREADS_API_ORIGIN);
    const all = new URLSearchParams({ ...params, access_token: credentials.accessToken });
    const init: RequestInit = {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(requestTimeoutMs),
    };
    if (method === 'POST') {
      init.body = all;
    } else {
      url.search = all.toString();
    }
    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(url, init);
      text = await response.text();
    } catch {
      throw new CallFailure('NETWORK');
    }
    if (!response.ok) {
      const detail = parseMetaError(text);
      const retryAfter = response.headers.get('retry-after');
      const retryAt =
        retryAfter && /^\d+$/.test(retryAfter)
          ? Math.ceil(now() / 1000) + Number(retryAfter)
          : undefined;
      const kind =
        method === 'POST' && !detail && response.status < 500
          ? 'INVALID_RESPONSE'
          : classifyMetaError(response.status, detail);
      throw new CallFailure(kind, {
        status: response.status,
        ...(detail && { detail }),
        ...(retryAt !== undefined && { retryAt }),
      });
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // cae al error de abajo
    }
    throw new CallFailure('INVALID_RESPONSE', { status: response.status });
  }

  /** Lecturas: reintento acotado ante corte de red o error transitorio. */
  async function read(path: string, params: Record<string, string> = {}) {
    for (let retry = 0; ; retry += 1) {
      try {
        return await attempt('GET', path, params);
      } catch (error) {
        if (
          !(error instanceof CallFailure) ||
          !['NETWORK', 'TRANSIENT'].includes(error.kind) ||
          retry >= readRetries
        ) {
          throw error;
        }
        await sleep(500 * 2 ** retry);
      }
    }
  }

  /** Traduce un fallo de un paso que no publica: nada se hizo visible. */
  function beforeWriteError(error: unknown): SocialRequestError {
    if (error instanceof SocialRequestError) return error;
    if (!(error instanceof CallFailure)) throw error;
    const reason: SocialFailure =
      error.kind === 'AUTH' || error.kind === 'RATE_LIMIT' || error.kind === 'REJECTED'
        ? error.kind
        : 'UNAVAILABLE';
    return new SocialRequestError(reason, {
      beforeWrite: true,
      ...(error.status !== undefined && { status: error.status }),
      ...(error.retryAt !== undefined && { retryAt: error.retryAt }),
      diagnostic: error.diagnostic,
    });
  }

  async function verifyIdentity() {
    const body = await read(versioned('me'), { fields: 'id,username' });
    if (
      typeof body.id !== 'string' ||
      body.id !== credentials.userId ||
      typeof body.username !== 'string' ||
      body.username.toLowerCase() !== credentials.username.toLowerCase()
    ) {
      throw new SocialRequestError('AUTH', { beforeWrite: true });
    }
    return { id: body.id, username: body.username };
  }

  async function publishingQuota() {
    const body = await read(versioned(`${credentials.userId}/threads_publishing_limit`), {
      fields: 'quota_usage,config',
    });
    const entry = Array.isArray(body.data) ? (body.data[0] as Record<string, unknown>) : undefined;
    const config = entry?.config as Record<string, unknown> | undefined;
    const used = entry?.quota_usage;
    const total = config?.quota_total;
    const windowSeconds = config?.quota_duration;
    if (
      typeof used !== 'number' ||
      typeof total !== 'number' ||
      typeof windowSeconds !== 'number'
    ) {
      throw new CallFailure('INVALID_RESPONSE');
    }
    return { used, total, windowSeconds };
  }

  async function containerStatus(containerId: string) {
    const body = await read(versioned(containerId), { fields: 'id,status,error_message' });
    if (typeof body.status !== 'string') throw new CallFailure('INVALID_RESPONSE');
    return body.status;
  }

  async function getPost(postId: string): Promise<ThreadsPostDetails> {
    if (!NUMERIC_ID.test(postId)) throw new SocialRequestError('REJECTED', { beforeWrite: true });
    const body = await read(versioned(postId), {
      fields: 'id,text,permalink,timestamp,media_type,link_attachment_url',
    }).catch((error: unknown) => {
      throw beforeWriteError(error);
    });
    if (body.id !== postId) throw new SocialRequestError('UNAVAILABLE', { beforeWrite: true });
    const details: ThreadsPostDetails = { id: postId };
    if (typeof body.text === 'string') details.text = body.text;
    if (typeof body.permalink === 'string') details.permalink = body.permalink;
    if (typeof body.timestamp === 'string') details.timestamp = body.timestamp;
    if (typeof body.media_type === 'string') details.mediaType = body.media_type;
    if (typeof body.link_attachment_url === 'string') {
      details.linkAttachmentUrl = body.link_attachment_url;
    }
    return details;
  }

  /** Recorre las publicaciones propias desde `since`; `null` solo si recorrió todo. */
  async function searchOwn(
    matches: (item: Record<string, unknown>) => boolean,
    sinceSeconds: number,
  ): Promise<PublishedSocialPost | null> {
    const seen = new Set<string>();
    let after: string | undefined;
    for (let page = 0; page < maxListPages; page += 1) {
      const body = await read(versioned(`${credentials.userId}/threads`), {
        fields: 'id,text,permalink,timestamp,link_attachment_url',
        since: String(sinceSeconds),
        limit: '100',
        ...(after !== undefined && { after }),
      });
      if (!Array.isArray(body.data)) throw new CallFailure('INVALID_RESPONSE');
      for (const raw of body.data as unknown[]) {
        if (!raw || typeof raw !== 'object') throw new CallFailure('INVALID_RESPONSE');
        const item = raw as Record<string, unknown>;
        if (!matches(item)) continue;
        if (typeof item.id !== 'string' || !NUMERIC_ID.test(item.id)) {
          throw new CallFailure('INVALID_RESPONSE');
        }
        return {
          postId: item.id,
          ...(typeof item.permalink === 'string' && { permalink: item.permalink }),
        };
      }
      const paging = body.paging as { next?: unknown; cursors?: { after?: unknown } } | undefined;
      const cursor = paging?.cursors?.after;
      if (paging?.next === undefined) return null;
      if (typeof cursor !== 'string' || cursor === '' || seen.has(cursor)) {
        throw new CallFailure('INVALID_RESPONSE');
      }
      seen.add(cursor);
      after = cursor;
    }
    // Más páginas que el tope: la búsqueda no fue completa.
    throw new CallFailure('INVALID_RESPONSE');
  }

  /** Después de un resultado ambiguo: si el contenedor quedó publicado, busca la publicación. */
  async function resolveAmbiguous(
    containerId: string,
    text: string,
    sinceSeconds: number,
    failure: CallFailure,
  ): Promise<PublishedSocialPost> {
    const ambiguous = new SocialRequestError('AMBIGUOUS', {
      ...(failure.status !== undefined && { status: failure.status }),
      diagnostic: failure.diagnostic,
    });
    try {
      if ((await containerStatus(containerId)) !== 'PUBLISHED') throw ambiguous;
      const found = await searchOwn((item) => item.text === text, sinceSeconds);
      if (found) return found;
    } catch {
      // Cualquier duda queda para la reconciliación del orquestador.
    }
    throw ambiguous;
  }

  async function publish(
    post: SocialPost,
    { deadline }: { deadline: number },
  ): Promise<PublishedSocialPost> {
    validatePost(post);
    const expired = () => new SocialRequestError('RESERVATION_EXPIRED', { beforeWrite: true });
    if (now() >= deadline) throw expired();
    const startedSeconds = Math.floor(now() / 1000) - 60;

    let containerId: string;
    try {
      await verifyIdentity();
      const quota = await publishingQuota();
      if (quota.used >= quota.total) {
        throw new SocialRequestError('RATE_LIMIT', { beforeWrite: true });
      }
      const created = await attempt('POST', versioned(`${credentials.userId}/threads`), {
        media_type: 'IMAGE',
        image_url: post.image.url,
        alt_text: post.image.alt,
        text: post.text,
      });
      if (typeof created.id !== 'string' || !NUMERIC_ID.test(created.id)) {
        throw new CallFailure('INVALID_RESPONSE');
      }
      containerId = created.id;

      let wait = firstPollDelayMs;
      for (;;) {
        if (now() + wait >= deadline) throw expired();
        await sleep(wait);
        const status = await containerStatus(containerId);
        if (status === 'FINISHED') break;
        if (status === 'ERROR' || status === 'EXPIRED') {
          throw new SocialRequestError('REJECTED', { beforeWrite: true });
        }
        if (status !== 'IN_PROGRESS') throw new CallFailure('INVALID_RESPONSE');
        wait = pollIntervalMs;
      }
    } catch (error) {
      throw beforeWriteError(error);
    }

    if (now() >= deadline) throw expired();
    let postId: string;
    try {
      const published = await attempt('POST', versioned(`${credentials.userId}/threads_publish`), {
        creation_id: containerId,
      });
      if (typeof published.id !== 'string' || !NUMERIC_ID.test(published.id)) {
        throw new CallFailure('INVALID_RESPONSE', { status: 200 });
      }
      postId = published.id;
    } catch (error) {
      if (!(error instanceof CallFailure)) throw error;
      if (error.kind === 'AUTH' || error.kind === 'RATE_LIMIT' || error.kind === 'REJECTED') {
        // Meta respondió un rechazo: no publicó.
        throw beforeWriteError(error);
      }
      return resolveAmbiguous(containerId, post.text, startedSeconds, error);
    }

    try {
      const details = await getPost(postId);
      return { postId, ...(details.permalink && { permalink: details.permalink }) };
    } catch {
      return { postId };
    }
  }

  async function findPublished(permalink: string, since: string) {
    const sinceMs = Date.parse(since);
    if (!/^\d{4}-\d{2}-\d{2}T/.test(since) || !Number.isFinite(sinceMs)) {
      throw new SocialRequestError('REJECTED', { beforeWrite: true });
    }
    const sinceSeconds = Math.floor(sinceMs / 1000);
    if (sinceSeconds < THREADS_EARLIEST_SINCE) {
      throw new SocialRequestError('REJECTED', { beforeWrite: true });
    }
    try {
      await verifyIdentity();
      return await searchOwn(
        (item) =>
          (typeof item.text === 'string' && containsLink(item.text, permalink)) ||
          item.link_attachment_url === permalink,
        sinceSeconds,
      );
    } catch (error) {
      if (error instanceof CallFailure && error.kind === 'INVALID_RESPONSE') {
        throw new SocialRequestError('AMBIGUOUS', { beforeWrite: true });
      }
      throw beforeWriteError(error);
    }
  }

  async function check() {
    const identity = await verifyIdentity().catch((error: unknown) => {
      throw beforeWriteError(error);
    });
    const result: Awaited<ReturnType<ThreadsClient['check']>> = {
      accountId: identity.id,
      username: identity.username,
    };
    try {
      const body = await read(versioned('debug_token'), { input_token: credentials.accessToken });
      const data = body.data as Record<string, unknown> | undefined;
      if (
        data?.is_valid === false ||
        (data?.user_id !== undefined && data.user_id !== identity.id)
      ) {
        throw new SocialRequestError('AUTH', { beforeWrite: true });
      }
      if (typeof data?.expires_at === 'number' && data.expires_at > 0) {
        result.tokenExpiresAt = new Date(data.expires_at * 1000).toISOString();
      }
      if (Array.isArray(data?.scopes) && data.scopes.every((s) => typeof s === 'string')) {
        result.permissions = [...(data.scopes as string[])];
      }
    } catch (error) {
      if (error instanceof SocialRequestError) throw error;
      // debug_token es opcional: puede no estar disponible para el tipo de token.
    }
    return result;
  }

  return {
    channel: 'threads',
    publish,
    findPublished,
    check,
    async verifyIdentity() {
      try {
        return await verifyIdentity();
      } catch (error) {
        throw beforeWriteError(error);
      }
    },
    async publishingQuota() {
      try {
        return await publishingQuota();
      } catch (error) {
        throw beforeWriteError(error);
      }
    },
    getPost,
    async deletePost(postId) {
      if (!NUMERIC_ID.test(postId)) throw new SocialRequestError('REJECTED', { beforeWrite: true });
      try {
        await verifyIdentity();
        const body = await attempt('DELETE', versioned(postId), {});
        if (body.success !== true) throw new CallFailure('INVALID_RESPONSE');
      } catch (error) {
        if (
          error instanceof CallFailure &&
          !['AUTH', 'RATE_LIMIT', 'REJECTED'].includes(error.kind)
        ) {
          throw new SocialRequestError('AMBIGUOUS', {
            ...(error.status !== undefined && { status: error.status }),
            diagnostic: error.diagnostic,
          });
        }
        throw beforeWriteError(error);
      }
    },
    async refreshAccessToken() {
      try {
        const body = await attempt('GET', '/refresh_access_token', {
          grant_type: 'th_refresh_token',
        });
        if (
          typeof body.access_token !== 'string' ||
          body.access_token === '' ||
          typeof body.expires_in !== 'number'
        ) {
          throw new CallFailure('INVALID_RESPONSE');
        }
        return { accessToken: body.access_token, expiresInSeconds: body.expires_in };
      } catch (error) {
        throw beforeWriteError(error);
      }
    },
  };
}

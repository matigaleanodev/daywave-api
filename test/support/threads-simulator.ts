/**
 * Simulador de la Threads API (graph.threads.com/v1.0) para pruebas: nunca sale a la red.
 *
 * Reproduce las respuestas documentadas por Meta: contenedor con `POST /{user-id}/threads`,
 * estado con `GET /{container-id}?fields=status,error_message` (IN_PROGRESS, FINISHED, ERROR,
 * EXPIRED, PUBLISHED), publicación con `POST /{user-id}/threads_publish`, lista propia con
 * `GET /{user-id}/threads` paginada por cursores, cuota con `threads_publishing_limit`, borrado y
 * renovación del token. Los errores usan el formato de Graph (`{ error: { code, … } }`).
 *
 * `failNext` inyecta fallos: de red antes de llegar al servidor, timeouts, respuestas HTTP de error
 * y "respuesta perdida", donde el servidor procesa la escritura pero el cliente no recibe nada (el
 * caso ambiguo que obliga a reconciliar).
 */
export interface SimulatedThreadsPost {
  id: string;
  text: string;
  imageUrl?: string;
  altText?: string;
  linkAttachment?: string;
  permalink: string;
  timestamp: string;
  containerId: string;
}

interface SimulatedContainer {
  id: string;
  mediaType: string;
  text?: string;
  imageUrl?: string;
  altText?: string;
  linkAttachment?: string;
  status: 'IN_PROGRESS' | 'FINISHED' | 'ERROR' | 'EXPIRED' | 'PUBLISHED';
  pollsUntilReady: number;
  errorMessage?: string;
}

export type SimulatedFailure =
  | { kind: 'network' }
  | { kind: 'timeout' }
  /** El servidor procesa la solicitud, pero la respuesta se pierde. */
  | { kind: 'lost-response' }
  | { kind: 'http'; status: number; body?: unknown; headers?: Record<string, string> }
  | {
      kind: 'graph-error';
      status?: number;
      code: number;
      subcode?: number;
      message?: string;
      transient?: boolean;
    };

export type SimulatedEndpoint =
  | 'me'
  | 'quota'
  | 'create'
  | 'status'
  | 'publish'
  | 'list'
  | 'media'
  | 'delete'
  | 'refresh'
  | 'debug';

export interface ThreadsSimulatorOptions {
  userId?: string;
  username?: string;
  accessToken?: string;
  /** Lecturas de estado que devuelven IN_PROGRESS antes de FINISHED. */
  pollsUntilReady?: number;
  quotaUsage?: number;
  quotaTotal?: number;
  /** Instante de las publicaciones creadas (ISO); por defecto el reloj real. */
  now?: () => Date;
  /** Tamaño máximo de página que devuelve el servidor simulado. */
  pageSize?: number;
}

export interface SimulatedCall {
  method: string;
  endpoint: SimulatedEndpoint | 'unknown';
  path: string;
  params: URLSearchParams;
  authorization: string | null;
}

const graphError = (
  status: number,
  code: number,
  message: string,
  extra: { subcode?: number; transient?: boolean; type?: string } = {},
) =>
  Response.json(
    {
      error: {
        message,
        type: extra.type ?? (code === 190 ? 'OAuthException' : 'THApiException'),
        code,
        ...(extra.subcode !== undefined && { error_subcode: extra.subcode }),
        ...(extra.transient !== undefined && { is_transient: extra.transient }),
        fbtrace_id: 'AbCdEfSimulated',
      },
    },
    { status },
  );

export function createThreadsSimulator(options: ThreadsSimulatorOptions = {}) {
  const userId = options.userId ?? '17841400000000001';
  const username = options.username ?? 'daywave365';
  let accessToken = options.accessToken ?? 'sim-threads-token';
  const now = options.now ?? (() => new Date());
  const pageSize = options.pageSize ?? 100;
  const containers = new Map<string, SimulatedContainer>();
  const posts: SimulatedThreadsPost[] = [];
  const calls: SimulatedCall[] = [];
  const queued: { endpoint: SimulatedEndpoint; failure: SimulatedFailure }[] = [];
  let sequence = 0;
  const state = {
    quotaUsage: options.quotaUsage ?? 0,
    quotaTotal: options.quotaTotal ?? 250,
    pollsUntilReady: options.pollsUntilReady ?? 1,
    /** El próximo contenedor termina en ERROR con este mensaje. */
    nextContainerError: undefined as string | undefined,
    scopes: ['threads_basic', 'threads_content_publish', 'threads_delete'],
    tokenIssuedAt: 1_798_000_000,
    tokenExpiresAt: 1_803_000_000,
  };
  const nextId = (base: string) => `${base}${String(++sequence).padStart(4, '0')}`;

  function classify(method: string, segments: string[]): SimulatedEndpoint | 'unknown' {
    const [first, second] = segments;
    if (segments.length === 1 && first === 'refresh_access_token') return 'refresh';
    if (first !== 'v1.0') return 'unknown';
    const resource = segments[1];
    if (segments.length === 2 && resource === 'me') return 'me';
    if (segments.length === 2 && resource === 'debug_token') return 'debug';
    if (segments.length === 3 && resource === userId) {
      const action = segments[2];
      if (action === 'threads') return method === 'POST' ? 'create' : 'list';
      if (action === 'threads_publish' && method === 'POST') return 'publish';
      if (action === 'threads_publishing_limit') return 'quota';
    }
    if (segments.length === 2 && second !== undefined) {
      if (method === 'DELETE') return 'delete';
      if (containers.has(resource!)) return 'status';
      return 'media';
    }
    return 'unknown';
  }

  function handle(
    endpoint: SimulatedEndpoint | 'unknown',
    params: URLSearchParams,
    segments: string[],
  ): Response {
    const token = params.get('access_token');
    if (token !== accessToken) {
      return graphError(400, 190, 'Invalid OAuth access token - Cannot parse access token');
    }
    switch (endpoint) {
      case 'me':
        return Response.json({ id: userId, username });
      case 'quota':
        return Response.json({
          data: [
            {
              quota_usage: state.quotaUsage,
              config: { quota_total: state.quotaTotal, quota_duration: 86400 },
            },
          ],
        });
      case 'create': {
        const mediaType = params.get('media_type') ?? '';
        const text = params.get('text') ?? undefined;
        if (!['TEXT', 'IMAGE', 'VIDEO', 'CAROUSEL'].includes(mediaType)) {
          return graphError(400, 100, 'Invalid parameter');
        }
        if (mediaType === 'TEXT' && !text) return graphError(400, 100, 'Param text is required');
        if (mediaType === 'IMAGE' && !params.get('image_url')) {
          return graphError(400, 100, 'Param image_url is required');
        }
        if (text && [...text].length > 500) {
          return graphError(400, 100, 'Param text must be at most 500 characters long.');
        }
        const links = new Set(text?.match(/https?:\/\/\S+/g) ?? []);
        if (links.size > 5) {
          return graphError(400, 100, 'THREADS_API__LINK_LIMIT_EXCEEDED');
        }
        const container: SimulatedContainer = {
          id: nextId('1800000000'),
          mediaType,
          status: 'IN_PROGRESS',
          pollsUntilReady: state.pollsUntilReady,
          ...(text !== undefined && { text }),
          ...(params.get('image_url') && { imageUrl: params.get('image_url')! }),
          ...(params.get('alt_text') && { altText: params.get('alt_text')! }),
          ...(params.get('link_attachment') && { linkAttachment: params.get('link_attachment')! }),
        };
        if (state.nextContainerError) {
          container.status = 'ERROR';
          container.errorMessage = state.nextContainerError;
          state.nextContainerError = undefined;
        } else if (container.pollsUntilReady <= 0) {
          container.status = 'FINISHED';
        }
        containers.set(container.id, container);
        return Response.json({ id: container.id });
      }
      case 'status': {
        const container = containers.get(segments[1]!)!;
        if (container.status === 'IN_PROGRESS') {
          container.pollsUntilReady -= 1;
          if (container.pollsUntilReady <= 0) container.status = 'FINISHED';
          return Response.json({ id: container.id, status: 'IN_PROGRESS' });
        }
        return Response.json({
          id: container.id,
          status: container.status,
          ...(container.errorMessage && { error_message: container.errorMessage }),
        });
      }
      case 'publish': {
        const container = containers.get(params.get('creation_id') ?? '');
        if (!container) return graphError(400, 100, 'Invalid creation_id');
        if (container.status === 'PUBLISHED') {
          return graphError(400, 10, 'The media has already been published', { subcode: 2207051 });
        }
        if (container.status !== 'FINISHED') {
          return graphError(400, 24, 'The media is not ready for publishing, please wait.', {
            subcode: 4279009,
          });
        }
        if (state.quotaUsage >= state.quotaTotal) {
          return graphError(400, 4, 'Application request limit reached', { transient: true });
        }
        state.quotaUsage += 1;
        container.status = 'PUBLISHED';
        const id = nextId('1790000000');
        const post: SimulatedThreadsPost = {
          id,
          text: container.text ?? '',
          permalink: `https://www.threads.com/@${username}/post/SIM${id.slice(-4)}`,
          timestamp: now()
            .toISOString()
            .replace(/\.\d{3}Z$/, '+0000'),
          containerId: container.id,
          ...(container.imageUrl && { imageUrl: container.imageUrl }),
          ...(container.altText && { altText: container.altText }),
          ...(container.linkAttachment && { linkAttachment: container.linkAttachment }),
        };
        posts.unshift(post);
        return Response.json({ id });
      }
      case 'media': {
        const post = posts.find(({ id }) => id === segments[1]);
        if (!post) return graphError(400, 100, 'Object does not exist', { subcode: 33 });
        return Response.json(serialize(post, params.get('fields'), username));
      }
      case 'list': {
        const since = parseTime(params.get('since'));
        const until = parseTime(params.get('until'));
        const limit = Math.min(Number(params.get('limit') ?? 25), pageSize, 100);
        const matching = posts.filter((post) => {
          const at = Date.parse(post.timestamp.replace('+0000', 'Z')) / 1000;
          return (since === undefined || at >= since) && (until === undefined || at <= until);
        });
        const start = params.get('after') ? Number(params.get('after')!.replace('cur', '')) : 0;
        const page = matching.slice(start, start + limit);
        const more = start + limit < matching.length;
        return Response.json({
          data: page.map((post) => serialize(post, params.get('fields'), username)),
          paging: {
            cursors: { before: `cur${start}`, after: `cur${start + page.length}` },
            ...(more && { next: 'https://graph.threads.com/v1.0/next-page' }),
          },
        });
      }
      case 'delete': {
        const index = posts.findIndex(({ id }) => id === segments[1]);
        if (index < 0) return graphError(400, 100, 'Object does not exist', { subcode: 33 });
        posts.splice(index, 1);
        return Response.json({ success: true, deleted_id: segments[1] });
      }
      case 'debug': {
        if (params.get('input_token') !== accessToken) {
          return graphError(400, 100, 'App_id in the input_token did not match the Viewing App');
        }
        return Response.json({
          data: {
            type: 'USER',
            application: 'Daywave',
            is_valid: true,
            issued_at: state.tokenIssuedAt,
            expires_at: state.tokenExpiresAt,
            scopes: state.scopes,
            user_id: userId,
          },
        });
      }
      case 'refresh': {
        if (params.get('grant_type') !== 'th_refresh_token') {
          return graphError(400, 100, 'Unsupported grant_type');
        }
        accessToken = `${accessToken}-r`;
        return Response.json({
          access_token: accessToken,
          token_type: 'bearer',
          expires_in: 5183944,
        });
      }
      default:
        return graphError(400, 100, 'Unknown path components');
    }
  }

  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = (init.method ?? 'GET').toUpperCase();
    const params = new URLSearchParams(url.search);
    if (init.body instanceof URLSearchParams) {
      for (const [key, value] of init.body) params.set(key, value);
    } else if (typeof init.body === 'string') {
      for (const [key, value] of new URLSearchParams(init.body)) params.set(key, value);
    }
    if (url.origin !== 'https://graph.threads.com') throw new TypeError('fetch failed');
    const segments = url.pathname.split('/').filter(Boolean);
    const endpoint = classify(method, segments);
    calls.push({
      method,
      endpoint,
      path: url.pathname,
      params,
      authorization: new Headers(init.headers).get('authorization'),
    });
    const index = queued.findIndex((item) => item.endpoint === endpoint);
    const failure = index >= 0 ? queued.splice(index, 1)[0]!.failure : undefined;
    if (failure?.kind === 'network') throw new TypeError('fetch failed');
    if (failure?.kind === 'timeout') {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    if (failure?.kind === 'http') {
      return new Response(
        failure.body === undefined ? 'Service Unavailable' : JSON.stringify(failure.body),
        { status: failure.status, headers: failure.headers ?? {} },
      );
    }
    if (failure?.kind === 'graph-error') {
      return graphError(failure.status ?? 400, failure.code, failure.message ?? 'Simulated error', {
        ...(failure.subcode !== undefined && { subcode: failure.subcode }),
        ...(failure.transient !== undefined && { transient: failure.transient }),
      });
    }
    const response = handle(endpoint, params, segments);
    if (failure?.kind === 'lost-response') throw new TypeError('fetch failed');
    return response;
  };

  return {
    fetch: fetch as typeof globalThis.fetch,
    userId,
    username,
    get accessToken() {
      return accessToken;
    },
    posts,
    containers,
    calls,
    state,
    failNext(endpoint: SimulatedEndpoint, failure: SimulatedFailure) {
      queued.push({ endpoint, failure });
    },
    callsTo: (endpoint: SimulatedEndpoint) => calls.filter((call) => call.endpoint === endpoint),
    /** Publicación ajena al cliente (por ejemplo hecha a mano) para probar la búsqueda. */
    addPost(post: Partial<SimulatedThreadsPost> & { text: string; timestamp: string }) {
      const id = post.id ?? nextId('1790000000');
      const full: SimulatedThreadsPost = {
        id,
        permalink: `https://www.threads.com/@${username}/post/SIM${id.slice(-4)}`,
        containerId: 'manual',
        ...post,
      };
      posts.push(full);
      posts.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      return full;
    },
  };
}

export type ThreadsSimulator = ReturnType<typeof createThreadsSimulator>;

function parseTime(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed / 1000 : undefined;
}

function serialize(post: SimulatedThreadsPost, fields: string | null, username: string) {
  const all: Record<string, unknown> = {
    id: post.id,
    media_product_type: 'THREADS',
    media_type: post.imageUrl ? 'IMAGE' : 'TEXT_POST',
    text: post.text,
    permalink: post.permalink,
    timestamp: post.timestamp,
    username,
    shortcode: post.permalink.split('/').pop(),
    ...(post.imageUrl && { media_url: post.imageUrl }),
    ...(post.altText && { alt_text: post.altText }),
    ...(post.linkAttachment && { link_attachment_url: post.linkAttachment }),
  };
  const wanted = (fields ?? 'id').split(',').map((field) => field.trim());
  return Object.fromEntries(Object.entries(all).filter(([key]) => wanted.includes(key)));
}

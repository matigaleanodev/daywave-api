/**
 * Graph API de Meta simulada en memoria, para pruebas y ensayos locales sin red. Reproduce lo que
 * documenta Meta para la publicación de una imagen en Instagram (contenedor + media_publish, estado
 * del contenedor, cupo de 24 h) y en una página de Facebook (POST /photos, published_posts), con el
 * formato de error de Graph. Permite inyectar fallas antes o después de que la escritura tenga
 * efecto, para probar resultados ambiguos sin red real.
 */

export interface SimulatedGraphOptions {
  accessToken?: string;
  /** Si se define, exige `appsecret_proof` como hace una app con "Require App Secret". */
  appSecret?: string;
  version?: string;
  instagram?: { id: string; username: string };
  page?: { id: string; name: string };
  /** Polls de estado que el contenedor tarda en pasar de IN_PROGRESS a FINISHED. */
  containerPolls?: number;
  quotaTotal?: number;
  now?: () => number;
  scopes?: string[];
  tokenExpiresAt?: number;
}

export interface SimulatedRequest {
  method: string;
  path: string;
  /** Parámetros de query y cuerpo, sin token ni appsecret_proof. */
  params: Record<string, string>;
}

type Fault =
  | { kind: 'network-before' }
  | { kind: 'network-after' }
  | { kind: 'error-after'; status: number; body: unknown }
  | { kind: 'response'; status: number; body: unknown; headers?: Record<string, string> };

interface Container {
  id: string;
  imageUrl: string;
  caption: string;
  altText?: string;
  status: 'IN_PROGRESS' | 'FINISHED' | 'ERROR' | 'EXPIRED' | 'PUBLISHED';
  polls: number;
  createdAt: number;
}

export interface SimulatedIgMedia {
  id: string;
  caption: string;
  timestamp: number;
  permalink: string;
  containerId: string;
  altText?: string;
}

export interface SimulatedPagePost {
  id: string;
  photoId: string;
  message: string;
  createdTime: number;
  url: string;
  altText?: string;
}

export function graphError(
  code: number,
  options: { subcode?: number; message?: string; transient?: boolean; status?: number } = {},
) {
  return {
    status: options.status ?? (code === 1 || code === 2 ? 500 : 400),
    body: {
      error: {
        message: options.message ?? `Simulated error ${code}`,
        type: 'OAuthException',
        code,
        ...(options.subcode !== undefined && { error_subcode: options.subcode }),
        ...(options.transient !== undefined && { is_transient: options.transient }),
        fbtrace_id: 'ASIMULATEDTRACE',
      },
    },
  };
}

const ISO = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, '+0000');

export function createSimulatedGraph(options: SimulatedGraphOptions = {}) {
  const token = options.accessToken ?? 'simulated-page-token';
  const version = options.version ?? 'v26.0';
  const ig = options.instagram ?? { id: '17841400000000001', username: 'daywave' };
  const page = options.page ?? { id: '100000000000001', name: 'Daywave' };
  const now = options.now ?? Date.now;
  const quotaTotal = options.quotaTotal ?? 50;
  const containers = new Map<string, Container>();
  const media: SimulatedIgMedia[] = [];
  const posts: SimulatedPagePost[] = [];
  const requests: SimulatedRequest[] = [];
  const faults: { match: (request: SimulatedRequest) => boolean; fault: Fault }[] = [];
  let sequence = 0;
  const nextId = (prefix: string) => `${prefix}${String(++sequence).padStart(6, '0')}`;

  const json = (status: number, body: unknown, headers?: Record<string, string>) =>
    Response.json(body, { status, ...(headers && { headers }) });
  const error = (...args: Parameters<typeof graphError>) => {
    const { status, body } = graphError(...args);
    return json(status, body);
  };

  function page24h<T>(
    items: T[],
    params: Record<string, string>,
    time: (item: T) => number,
    basePath: string,
  ) {
    const since = params.since ? Number(params.since) * 1000 : -Infinity;
    const until = params.until ? Number(params.until) * 1000 : Infinity;
    const limit = Math.min(Number(params.limit ?? 25), 100);
    const filtered = items
      .filter((item) => time(item) >= since && time(item) <= until)
      .sort((a, b) => time(b) - time(a));
    const start = params.after ? Number(Buffer.from(params.after, 'base64url').toString()) : 0;
    const slice = filtered.slice(start, start + limit);
    const end = start + slice.length;
    const after = Buffer.from(String(end)).toString('base64url');
    const next = new URL(`https://graph.facebook.com/${version}/${basePath}`);
    for (const [key, value] of Object.entries(params)) next.searchParams.set(key, value);
    next.searchParams.set('after', after);
    return {
      slice,
      paging: {
        cursors: { before: Buffer.from(String(start)).toString('base64url'), after },
        ...(end < filtered.length && { next: next.toString() }),
      },
    };
  }

  function route(method: string, segments: string[], params: Record<string, string>) {
    const [first, edge] = segments;
    if (method === 'GET' && first === 'debug_token') {
      return json(200, {
        data: {
          app_id: '1000000000000001',
          type: 'PAGE',
          is_valid: params.input_token === token,
          expires_at: options.tokenExpiresAt ?? 0,
          data_access_expires_at: 0,
          scopes: options.scopes ?? [
            'pages_show_list',
            'pages_read_engagement',
            'pages_read_user_content',
            'pages_manage_posts',
            'instagram_basic',
            'instagram_content_publish',
          ],
          profile_id: page.id,
        },
      });
    }
    if (first === ig.id) {
      if (method === 'GET' && edge === undefined) {
        return json(200, { id: ig.id, username: ig.username });
      }
      if (method === 'GET' && edge === 'content_publishing_limit') {
        const since = now() - 86_400_000;
        const used = media.filter((item) => item.timestamp > since).length;
        return json(200, {
          data: [{ quota_usage: used, config: { quota_total: quotaTotal, quota_duration: 86400 } }],
        });
      }
      if (method === 'POST' && edge === 'media') {
        if (!params.image_url) return error(100, { message: 'image_url is required' });
        if ((params.caption ?? '').length > 2200) {
          return error(36004, { subcode: 2207010, message: 'Caption too long' });
        }
        const id = nextId('178900000');
        containers.set(id, {
          id,
          imageUrl: params.image_url,
          caption: params.caption ?? '',
          ...(params.alt_text !== undefined && { altText: params.alt_text }),
          status: 'IN_PROGRESS',
          polls: 0,
          createdAt: now(),
        });
        return json(200, { id });
      }
      if (method === 'POST' && edge === 'media_publish') {
        const container = containers.get(params.creation_id ?? '');
        if (!container) {
          return error(24, { subcode: 2207008, message: 'The media builder does not exist' });
        }
        if (now() - container.createdAt > 86_400_000) container.status = 'EXPIRED';
        if (container.status === 'IN_PROGRESS') {
          return error(9007, {
            subcode: 2207027,
            message: 'The media is not ready for publishing',
          });
        }
        if (container.status !== 'FINISHED') {
          // Meta no documenta qué responde al publicar dos veces; se modela como rechazo.
          return error(100, { message: `Container is ${container.status}` });
        }
        const used = media.filter((item) => item.timestamp > now() - 86_400_000).length;
        if (used >= quotaTotal) {
          return error(9, { subcode: 2207042, message: 'Reached maximum number of posts' });
        }
        container.status = 'PUBLISHED';
        const id = nextId('179200000');
        media.push({
          id,
          caption: container.caption,
          timestamp: now(),
          permalink: `https://www.instagram.com/p/SIM${id}/`,
          containerId: container.id,
          ...(container.altText !== undefined && { altText: container.altText }),
        });
        return json(200, { id });
      }
      if (method === 'GET' && edge === 'media') {
        const { slice, paging } = page24h(
          media,
          params,
          (item) => item.timestamp,
          `${ig.id}/media`,
        );
        return json(200, {
          data: slice.map((item) => ({
            id: item.id,
            caption: item.caption,
            timestamp: ISO(item.timestamp),
            permalink: item.permalink,
          })),
          paging,
        });
      }
    }
    if (first === page.id) {
      if (method === 'GET' && edge === undefined) {
        return json(200, {
          id: page.id,
          name: page.name,
          ...(params.fields?.includes('instagram_business_account') && {
            instagram_business_account: { id: ig.id, username: ig.username },
          }),
        });
      }
      if (method === 'POST' && edge === 'photos') {
        if (!params.url) return error(324, { message: 'Missing or invalid image file' });
        const photoId = nextId('90000000');
        const id = `${page.id}_${nextId('80000000')}`;
        posts.push({
          id,
          photoId,
          message: params.caption ?? '',
          createdTime: now(),
          url: params.url,
          ...(params.alt_text_custom !== undefined && { altText: params.alt_text_custom }),
        });
        return json(200, { id: photoId, post_id: id });
      }
      if (method === 'GET' && edge === 'published_posts') {
        const { slice, paging } = page24h(
          posts,
          params,
          (item) => item.createdTime,
          `${page.id}/published_posts`,
        );
        return json(200, {
          data: slice.map((item) => ({
            id: item.id,
            message: item.message,
            created_time: ISO(item.createdTime),
            permalink_url: `https://www.facebook.com/${item.id}`,
          })),
          paging,
        });
      }
    }
    const container = containers.get(first ?? '');
    if (method === 'GET' && container && edge === undefined) {
      if (
        container.status === 'IN_PROGRESS' &&
        ++container.polls >= (options.containerPolls ?? 1)
      ) {
        container.status = 'FINISHED';
      }
      if (container.status !== 'PUBLISHED' && now() - container.createdAt > 86_400_000) {
        container.status = 'EXPIRED';
      }
      return json(200, {
        id: container.id,
        status_code: container.status,
        status: container.status === 'ERROR' ? 'Error: 2207052' : container.status,
      });
    }
    const item = media.find((entry) => entry.id === first);
    if (method === 'GET' && item && edge === undefined) {
      return json(200, { id: item.id, permalink: item.permalink });
    }
    return error(100, { subcode: 33, message: 'Unsupported request' });
  }

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.origin !== 'https://graph.facebook.com') throw new TypeError('fetch failed');
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.shift() !== version) return error(2635, { message: 'Unsupported API version' });
    const all = new URLSearchParams(url.search);
    if (init?.body instanceof URLSearchParams) {
      for (const [key, value] of init.body) all.set(key, value);
    } else if (typeof init?.body === 'string') {
      for (const [key, value] of new URLSearchParams(init.body)) all.set(key, value);
    }
    const authorization = new Headers(init?.headers).get('authorization');
    const presented = authorization?.replace(/^Bearer /, '') ?? all.get('access_token');
    const proof = all.get('appsecret_proof');
    all.delete('access_token');
    all.delete('appsecret_proof');
    const params = Object.fromEntries(all);
    const request = { method, path: `/${segments.join('/')}`, params };
    requests.push(request);

    const index = faults.findIndex((entry) => entry.match(request));
    const fault = index >= 0 ? faults.splice(index, 1)[0]!.fault : undefined;
    if (fault?.kind === 'network-before') throw new TypeError('fetch failed');
    if (fault?.kind === 'response') return json(fault.status, fault.body, fault.headers);

    if (presented !== token) return error(190, { subcode: 463, message: 'Invalid OAuth token' });
    if (options.appSecret !== undefined) {
      const { createHmac } = await import('node:crypto');
      const expected = createHmac('sha256', options.appSecret).update(token).digest('hex');
      if (proof !== expected) return error(100, { message: 'Invalid appsecret_proof' });
    }
    const response = route(method, segments, params);
    if (fault?.kind === 'network-after') throw new TypeError('fetch failed');
    if (fault?.kind === 'error-after') return json(fault.status, fault.body);
    return response;
  };

  return {
    fetch: fetcher,
    instagram: ig,
    page,
    token,
    requests,
    media,
    posts,
    containers,
    /** La próxima solicitud que cumpla `match` falla como se indica (una sola vez). */
    failNext(match: (request: SimulatedRequest) => boolean, fault: Fault) {
      faults.push({ match, fault });
    },
    /** Marca un contenedor como fallido (por ejemplo, Meta no pudo descargar la imagen). */
    failContainer(id: string) {
      const container = containers.get(id);
      if (container) container.status = 'ERROR';
    },
    writes() {
      return requests.filter((request) => request.method !== 'GET');
    },
  };
}

export type SimulatedGraph = ReturnType<typeof createSimulatedGraph>;

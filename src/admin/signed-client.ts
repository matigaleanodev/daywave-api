import { createHash, createHmac } from 'node:crypto';
import { SignatureV4, type SignatureV4Init } from '@smithy/signature-v4';
import type { AdminTransport } from './editorial-requests.ts';
import { adminPath } from './route-table.ts';

type Bytes = string | ArrayBuffer | ArrayBufferView;

const toBytes = (value: Bytes) =>
  typeof value === 'string'
    ? Buffer.from(value)
    : ArrayBuffer.isView(value)
      ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      : Buffer.from(value);

class Sha256 {
  readonly #hash: ReturnType<typeof createHash> | ReturnType<typeof createHmac>;
  constructor(secret?: Bytes) {
    this.#hash =
      secret === undefined ? createHash('sha256') : createHmac('sha256', toBytes(secret));
  }
  update(data: Bytes) {
    this.#hash.update(toBytes(data));
  }
  async digest() {
    return this.#hash.digest();
  }
}

export class AdminRequestError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly code: string | undefined;

  constructor(status: number, body: unknown) {
    super(`API editorial: HTTP ${status}`);
    this.name = 'AdminRequestError';
    this.status = status;
    this.body = body;
    const error = (body as { error?: { code?: unknown } } | null)?.error;
    this.code = typeof error?.code === 'string' ? error.code : undefined;
  }
}

export function createSignedAdminClient({
  origin,
  region,
  credentials,
  now = () => new Date(),
  fetcher = fetch,
}: {
  origin: string;
  region: string;
  credentials: SignatureV4Init['credentials'];
  now?: () => Date;
  fetcher?: typeof fetch;
}): AdminTransport {
  const endpoint = URL.parse(origin);
  const suffix = `.execute-api.${region}.amazonaws.com`;
  const apiId = endpoint?.hostname.endsWith(suffix)
    ? endpoint.hostname.slice(0, -suffix.length)
    : '';
  if (
    endpoint?.protocol !== 'https:' ||
    !/^[a-z0-9]+$/.test(apiId) ||
    endpoint.port ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    endpoint.pathname !== '/'
  ) {
    throw new Error('ADMIN_API_URL debe ser la salida AdminApiUrl del stack de la región');
  }
  const signer = new SignatureV4({ credentials, region, service: 'execute-api', sha256: Sha256 });
  return async ({ method, path, query = {}, body }) => {
    if (
      !/^\/[A-Za-z0-9._%/-]+$/.test(path) ||
      path.includes('//') ||
      path.split('/').some((part) => part === '..' || part === '.')
    ) {
      throw new Error('Ruta de API editorial no válida');
    }
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const canonicalPath = adminPath(path);
    const target = new URL(canonicalPath, endpoint);
    if (target.pathname !== canonicalPath) throw new Error('Ruta de API editorial no válida');
    const params = Object.entries(query)
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      .join('&');
    if (params) target.search = params;
    const request = await signer.sign(
      {
        method,
        protocol: target.protocol,
        hostname: target.hostname,
        path: target.pathname,
        query,
        headers: {
          host: target.host,
          ...(payload !== undefined && { 'content-type': 'application/json' }),
        },
        ...(payload !== undefined && { body: payload }),
      },
      { signingDate: now() },
    );
    const response = await fetcher(target, {
      method,
      headers: request.headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      ...(payload !== undefined && { body: payload }),
    });
    const result: unknown = await response.json().catch(() => null);
    if (!response.ok)
      throw new AdminRequestError(
        response.status,
        result ?? {
          error: {
            code: 'TRANSPORT_ERROR',
            message: `API editorial: HTTP ${response.status}`,
          },
        },
      );
    if (typeof result !== 'object' || result === null || !Object.hasOwn(result, 'data')) {
      throw new Error('La API editorial no devolvió la respuesta esperada');
    }
    return result;
  };
}

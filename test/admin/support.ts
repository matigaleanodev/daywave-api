import type { APIGatewayProxyEventV2, Context } from 'aws-lambda';
import { createAdminHandler, type AdminAppOptions } from '../../src/admin/app.ts';
import { ADMIN_ROUTES, adminPath } from '../../src/admin/route-table.ts';

export const ACCOUNT = '650387442642';
export const USER_ARN = `arn:aws:iam::${ACCOUNT}:user/editor`;

// Respuestas JSON leídas en las pruebas sin repetir cada contrato.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

interface Call {
  body?: unknown;
  rawBody?: string;
  base64?: boolean;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  iam?: { accountId?: string; userArn?: string } | null;
}

/** Simula lo que API Gateway entrega: parámetros de ruta resueltos y contexto IAM. */
function pathParameters(method: string, path: string) {
  for (const [routeMethod, pattern] of ADMIN_ROUTES) {
    if (routeMethod !== method) continue;
    const names: string[] = [];
    const regex = new RegExp(
      `^${adminPath(pattern).replace(/\{(\w+)\}/g, (_m, name: string) => {
        names.push(name);
        return '([^/]+)';
      })}$`,
    );
    const match = regex.exec(path);
    if (match) {
      return Object.fromEntries(names.map((name, i) => [name, decodeURIComponent(match[i + 1]!)]));
    }
  }
  return undefined;
}

export function adminClient(
  options: Omit<AdminAppOptions, 'accountId' | 'modelActive'> &
    Partial<Pick<AdminAppOptions, 'accountId' | 'modelActive'>>,
) {
  const logs: string[] = [];
  const handler = createAdminHandler({
    accountId: ACCOUNT,
    // Por defecto, una tabla con la carga inicial hecha.
    modelActive: () => Promise.resolve(true),
    log: (line) => logs.push(line),
    ...options,
  });
  async function call(method: string, path: string, call: Call = {}) {
    const params = pathParameters(method, path);
    const hasBody = call.body !== undefined || call.rawBody !== undefined;
    const event = {
      version: '2.0',
      routeKey: `${method} ${path}`,
      rawPath: path,
      headers: {
        ...(hasBody && { 'content-type': 'application/json' }),
        ...call.headers,
      },
      ...(call.query && { queryStringParameters: call.query }),
      ...(params && { pathParameters: params }),
      ...(hasBody && {
        body: call.rawBody ?? JSON.stringify(call.body),
        isBase64Encoded: call.base64 ?? false,
      }),
      requestContext: {
        requestId: 'apigw-1',
        http: { method, path },
        ...(call.iam !== null && {
          authorizer: { iam: call.iam ?? { accountId: ACCOUNT, userArn: USER_ARN } },
        }),
      },
    } as unknown as APIGatewayProxyEventV2;
    const response = (await handler(event, {
      getRemainingTimeInMillis: () => 25_000,
    } as unknown as Context)) as {
      statusCode: number;
      headers: Record<string, string>;
      body: string;
    };
    return {
      status: response.statusCode,
      headers: response.headers,
      body: JSON.parse(response.body) as Json,
    };
  }
  return { call, logs };
}

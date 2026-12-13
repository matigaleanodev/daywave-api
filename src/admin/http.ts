import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

/** Respuestas de operación: nunca se guardan en caches ni se interpretan como otro tipo. */
export function adminResponse(
  statusCode: number,
  body: unknown,
  requestId?: string,
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...(requestId ? { 'x-request-id': requestId } : {}),
    },
    body: JSON.stringify(body),
  };
}

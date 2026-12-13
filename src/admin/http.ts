import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import type { Outcome } from '../editorial/service.ts';
import type { Evaluation } from '../editorial/types.ts';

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

export function adminEvaluation({
  blocking,
  review,
  warnings,
  exceptionsUsed,
  rulesVersion,
}: Evaluation) {
  return { blocking, review, warnings, exceptionsUsed, rulesVersion };
}

/** Lectura: `{ data, evaluation: null, eventId: null, ...metadata }`. */
export const adminData = (event: APIGatewayProxyEventV2, value: unknown, metadata: object = {}) =>
  adminResponse(
    200,
    { data: value, evaluation: null, eventId: null, ...metadata },
    event.requestContext?.requestId,
  );

/** Escritura: el resultado del caso de uso con la evaluación resumida y su `eventId`. */
export const adminOutcome = (event: APIGatewayProxyEventV2, result: Outcome<unknown>) =>
  adminResponse(
    200,
    {
      ...result,
      evaluation: result.evaluation ? adminEvaluation(result.evaluation) : null,
      eventId: result.eventId ?? null,
    },
    event.requestContext?.requestId,
  );

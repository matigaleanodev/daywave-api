import middy from '@middy/core';
import httpRouterHandler from '@middy/http-router';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { EditorialError } from '../editorial/service.ts';
import {
  AdminError,
  editorialModelInactive,
  forbidden,
  fromEditorialError,
  routeNotFound,
} from './errors.ts';
import { adminResponse } from './http.ts';
import { createAdminRoutes, type AdminDependencies } from './routes.ts';

type AdminMiddleware = middy.MiddlewareObj<
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2
>;

export interface AdminAppOptions extends AdminDependencies {
  /** Cuenta AWS de la identidad que firma: defensa en profundidad además de la ruta IAM. */
  accountId: string;
  /**
   * ¿Ya existe `CONFIG/editorial-model`? La API no puede activar el modelo editorial: sin la
   * carga inicial solo acepta lecturas y ensayos (`dryRun`).
   */
  modelActive: () => Promise<boolean>;
  log?: (line: string) => void;
}

interface IamContext {
  accountId?: string;
  userArn?: string;
}

const iamOf = (event: APIGatewayProxyEventV2): IamContext | undefined =>
  (event.requestContext as { authorizer?: { iam?: IamContext } } | undefined)?.authorizer?.iam;

/**
 * API Gateway ya exige SigV4 en cada ruta. Si el evento llega sin contexto IAM (ruta mal
 * declarada, invocación directa) o de otra cuenta, se rechaza antes de tocar datos.
 */
function iamGuard(accountId: string): AdminMiddleware {
  return {
    before: (request) => {
      const iam = iamOf(request.event);
      if (!iam?.accountId || iam.accountId !== accountId) throw forbidden();
    },
  };
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'DELETE']);

/** Ensayo explícito: el cuerpo pide `dryRun: true` (la validación de la ruta hace el resto). */
function isDryRun(body: string | undefined): boolean {
  try {
    return (JSON.parse(body ?? 'null') as { dryRun?: unknown } | null)?.dryRun === true;
  } catch {
    return false;
  }
}

/**
 * Ninguna escritura sin la carga inicial: la primera asignación escribiría la marca del modelo
 * editorial y bloquearía el generador legacy antes de tiempo.
 */
function activationGuard(modelActive: () => Promise<boolean>): AdminMiddleware {
  return {
    before: async (request) => {
      const method = request.event.requestContext?.http?.method ?? '';
      if (!WRITE_METHODS.has(method) || isDryRun(request.event.body)) return;
      if (!(await modelActive())) throw editorialModelInactive();
    },
  };
}

/** Una línea por solicitud, sin cuerpos ni textos editoriales: ruta, estado y correlación. */
function accessLog(log: (line: string) => void): AdminMiddleware {
  let started = 0;
  const write = (
    request: middy.Request<APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2>,
  ) => {
    const response = request.response;
    let outcome: Record<string, unknown> = {};
    try {
      const body = JSON.parse(response?.body ?? '{}') as {
        requestId?: unknown;
        dryRun?: unknown;
        replayed?: unknown;
        error?: { code?: unknown };
      };
      if (body.error) outcome = { errorCode: body.error.code };
      else if (typeof body.requestId === 'string') {
        outcome = { commandId: body.requestId, dryRun: body.dryRun, replayed: body.replayed };
      }
    } catch {
      // La respuesta siempre es JSON; si no, solo se omiten estos campos.
    }
    log(
      JSON.stringify({
        event: 'admin-request',
        requestId: request.event.requestContext?.requestId,
        route: `${request.event.requestContext?.http?.method} ${request.event.rawPath}`,
        status: response?.statusCode,
        durationMs: Date.now() - started,
        ...outcome,
      }),
    );
  };
  return {
    before: () => {
      started = Date.now();
    },
    after: write,
    onError: write,
  };
}

/** Errores con el contrato `{ error: { code, message, requestId } }`, sin detalles internos. */
function errorMiddleware(log: (line: string) => void): AdminMiddleware {
  return {
    onError: (request) => {
      const requestId = request.event.requestContext?.requestId;
      const error = request.error;
      let adminError: AdminError;
      if (error instanceof AdminError) adminError = error;
      else if (error instanceof EditorialError) adminError = fromEditorialError(error);
      else {
        adminError = new AdminError('INTERNAL_ERROR', 500, 'Internal server error');
        log(
          JSON.stringify({
            event: 'admin-unhandled-error',
            requestId,
            name: error instanceof Error ? error.name : typeof error,
          }),
        );
      }
      request.response = adminResponse(
        adminError.statusCode,
        {
          error: {
            code: adminError.code,
            message: adminError.message,
            ...(requestId ? { requestId } : {}),
            ...(adminError.evaluation ? { evaluation: adminError.evaluation } : {}),
          },
        },
        requestId,
      );
    },
  };
}

export function createAdminHandler({
  accountId,
  modelActive,
  log = console.log,
  ...dependencies
}: AdminAppOptions) {
  return middy<APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2>()
    .use(accessLog(log))
    .use(errorMiddleware(log))
    .use(iamGuard(accountId))
    .use(activationGuard(modelActive))
    .handler(
      httpRouterHandler<APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2>({
        routes: createAdminRoutes(dependencies),
        notFoundResponse: () => {
          throw routeNotFound();
        },
      }),
    );
}

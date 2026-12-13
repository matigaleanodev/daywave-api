import type { EditorialError, EditorialErrorCode } from '../editorial/service.ts';
import type { Evaluation } from '../editorial/types.ts';

export type AdminErrorCode =
  | 'INVALID_REQUEST'
  | 'INVALID_PATH_PARAMETER'
  | 'INVALID_QUERY_PARAMETER'
  | 'INVALID_BODY'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'PAYLOAD_TOO_LARGE'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'ROUTE_NOT_FOUND'
  | 'RULE_VIOLATION'
  | 'ALREADY_USED'
  | 'VERSION_CONFLICT'
  | 'EDITORIAL_MODEL_INACTIVE'
  | 'REQUEST_REUSED'
  | 'ALREADY_VISIBLE'
  | 'PROTECTED'
  | 'PINNED'
  | 'NOT_IMPLEMENTED'
  | 'ALREADY_EXISTS'
  | 'PROVIDER_UNAVAILABLE'
  | 'INTERNAL_ERROR';

export class AdminError extends Error {
  readonly code: AdminErrorCode;
  readonly statusCode: number;
  readonly evaluation: Evaluation | undefined;

  constructor(code: AdminErrorCode, statusCode: number, message: string, evaluation?: Evaluation) {
    super(message);
    this.name = 'AdminError';
    this.code = code;
    this.statusCode = statusCode;
    this.evaluation = evaluation;
  }
}

/** Errores del dominio editorial con su código HTTP (contrato de diseno-backend/api-cli). */
const EDITORIAL_STATUS: Record<EditorialErrorCode, [AdminErrorCode, number]> = {
  INVALID: ['INVALID_REQUEST', 400],
  NOT_FOUND: ['NOT_FOUND', 404],
  RULE_VIOLATION: ['RULE_VIOLATION', 422],
  REVIEW_REQUIRED: ['RULE_VIOLATION', 422],
  DATE_TAKEN: ['ALREADY_USED', 409],
  VERSION_CONFLICT: ['VERSION_CONFLICT', 409],
  REQUEST_REUSED: ['REQUEST_REUSED', 409],
  ALREADY_VISIBLE: ['ALREADY_VISIBLE', 410],
  PINNED: ['PINNED', 423],
  PROTECTED: ['PROTECTED', 423],
  ALREADY_EXISTS: ['ALREADY_EXISTS', 409],
  PROVIDER_UNAVAILABLE: ['PROVIDER_UNAVAILABLE', 502],
};

export function fromEditorialError(error: EditorialError): AdminError {
  const [code, status] = EDITORIAL_STATUS[error.code];
  return new AdminError(code, status, error.message, error.evaluation);
}

export const invalidPath = (name: string, message: string) =>
  new AdminError('INVALID_PATH_PARAMETER', 400, `${name}: ${message}`);
export const invalidQuery = (name: string, message: string) =>
  new AdminError('INVALID_QUERY_PARAMETER', 400, `${name}: ${message}`);
export const invalidBody = (message: string) => new AdminError('INVALID_BODY', 400, message);
export const routeNotFound = () => new AdminError('ROUTE_NOT_FOUND', 404, 'Route does not exist');
export const forbidden = () => new AdminError('FORBIDDEN', 403, 'Forbidden');
export const notImplemented = (what: string) =>
  new AdminError('NOT_IMPLEMENTED', 501, `${what} is not available yet`);
export const editorialModelInactive = () =>
  new AdminError(
    'EDITORIAL_MODEL_INACTIVE',
    409,
    'The editorial model is not active: run and verify the initial load first',
  );

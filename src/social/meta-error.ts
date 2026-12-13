/**
 * Errores de las APIs de Meta (Graph para Instagram y Facebook, Threads). Ambas responden
 * `{ "error": { message, type, code, error_subcode, is_transient, fbtrace_id } }`.
 *
 * Fuente: https://developers.facebook.com/docs/graph-api/guides/error-handling (códigos 1, 2, 4,
 * 10, 17, 102, 190, 200-299, 341, 368, 506 y subcódigos 458-467). 32 y 613 son los límites de tasa
 * por página y por llamada que Graph informa con el mismo tratamiento que 4 y 17.
 */
export interface MetaErrorDetail {
  code?: number;
  subcode?: number;
  type?: string;
  transient?: boolean;
  /** Acotado: puede terminar en logs. Meta no devuelve credenciales en él. */
  message?: string;
}

export type MetaErrorClass = 'AUTH' | 'RATE_LIMIT' | 'TRANSIENT' | 'DUPLICATE' | 'REJECTED';

const MAX_MESSAGE = 200;
const RATE_LIMIT_CODES = new Set([4, 17, 32, 341, 368, 613]);
const AUTH_CODES = new Set([10, 102, 190]);
const AUTH_SUBCODES = new Set([458, 459, 460, 463, 464, 467]);
const TRANSIENT_CODES = new Set([1, 2]);

export function parseMetaError(text: string): MetaErrorDetail | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const error =
    parsed && typeof parsed === 'object' ? (parsed as { error?: unknown }).error : undefined;
  if (!error || typeof error !== 'object') return undefined;
  const raw = error as Record<string, unknown>;
  const detail: MetaErrorDetail = {};
  if (typeof raw.code === 'number') detail.code = raw.code;
  if (typeof raw.error_subcode === 'number') detail.subcode = raw.error_subcode;
  if (typeof raw.type === 'string') detail.type = raw.type;
  if (typeof raw.is_transient === 'boolean') detail.transient = raw.is_transient;
  if (typeof raw.message === 'string') detail.message = raw.message.slice(0, MAX_MESSAGE);
  return Object.keys(detail).length > 0 ? detail : undefined;
}

export function classifyMetaError(
  status: number,
  detail: MetaErrorDetail | undefined,
): MetaErrorClass {
  const code = detail?.code;
  if (code !== undefined) {
    if (RATE_LIMIT_CODES.has(code)) return 'RATE_LIMIT';
    if (
      AUTH_CODES.has(code) ||
      (code >= 200 && code <= 299) ||
      (detail?.subcode !== undefined && AUTH_SUBCODES.has(detail.subcode))
    ) {
      return 'AUTH';
    }
    if (code === 506) return 'DUPLICATE';
    if (TRANSIENT_CODES.has(code) || detail?.transient === true) return 'TRANSIENT';
    return status >= 500 ? 'TRANSIENT' : 'REJECTED';
  }
  if (status === 429) return 'RATE_LIMIT';
  if (status === 401 || status === 403) return 'AUTH';
  if (status >= 500 || status === 408) return 'TRANSIENT';
  return 'REJECTED';
}

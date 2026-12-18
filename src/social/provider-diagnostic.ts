/**
 * Diagnóstico de un rechazo del proveedor (Meta o Threads) que se guarda en el registro de
 * distribución y se muestra en el CLI y los workflows. Solo contiene datos que Meta documenta
 * como seguros (código, subcódigo, tipo, mensaje y `fbtrace_id`) y siempre pasa por un
 * sanitizador: nunca debe quedar un token, una credencial, una URL (firmada o no) ni un ID largo.
 */
export interface ProviderDiagnostic {
  /** Operación de Graph sin IDs, por ejemplo `POST {id}/photos`. */
  operation?: string;
  code?: number;
  subcode?: number;
  type?: string;
  /** Mensaje del proveedor, sanitizado y acotado. */
  message?: string;
  fbtraceId?: string;
}

export const MAX_DIAGNOSTIC_MESSAGE = 200;

const SECRET_PARAMETER =
  /\b(access_token|appsecret_proof|client_secret|refresh_token|token|signature|sig|key|secret)=\S+/giu;
const URL_LIKE = /\b(?:https?:\/\/|www\.)\S+/giu;
const BEARER = /\bBearer\s+\S+/giu;
// Tokens de Meta (EAA…, THAA…, IG…) y cualquier cadena opaca larga: se tratan como credenciales.
const TOKEN_PREFIXED = /\b(?:EAA|THAA|THQ|IGQ|IGAA)[A-Za-z0-9_-]{8,}/gu;
const OPAQUE_RUN = /\b[A-Za-z0-9_-]{32,}\b/gu;
const LONG_NUMBER = /\b\d{10,}\b/gu;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]+/gu;

/** Texto libre de Meta sin credenciales, URLs ni IDs largos, acotado a 200 caracteres. */
export function sanitizeProviderText(value: string, max = MAX_DIAGNOSTIC_MESSAGE): string {
  const text = value
    .replace(CONTROL, ' ')
    .replace(SECRET_PARAMETER, '$1=[redacted]')
    .replace(BEARER, 'Bearer [redacted]')
    .replace(URL_LIKE, '[url]')
    .replace(TOKEN_PREFIXED, '[redacted]')
    .replace(OPAQUE_RUN, '[redacted]')
    .replace(LONG_NUMBER, '[id]')
    .replace(/\s+/gu, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const FBTRACE = /^[A-Za-z0-9_+/=-]{6,24}$/u;
const int = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;

/** Normaliza y sanitiza cualquier entrada; devuelve `undefined` si no queda ningún dato. */
export function toProviderDiagnostic(raw: {
  operation?: unknown;
  code?: unknown;
  subcode?: unknown;
  type?: unknown;
  message?: unknown;
  fbtraceId?: unknown;
}): ProviderDiagnostic | undefined {
  const diagnostic: ProviderDiagnostic = {};
  const text = (value: unknown, max: number) =>
    typeof value === 'string' && value.trim() ? sanitizeProviderText(value, max) : undefined;
  const operation = text(raw.operation, 80);
  const type = text(raw.type, 40);
  const message = text(raw.message, MAX_DIAGNOSTIC_MESSAGE);
  if (operation) diagnostic.operation = operation;
  if (int(raw.code) !== undefined) diagnostic.code = int(raw.code)!;
  if (int(raw.subcode) !== undefined) diagnostic.subcode = int(raw.subcode)!;
  if (type) diagnostic.type = type;
  if (message) diagnostic.message = message;
  if (typeof raw.fbtraceId === 'string' && FBTRACE.test(raw.fbtraceId)) {
    diagnostic.fbtraceId = raw.fbtraceId;
  }
  return Object.keys(diagnostic).length > 0 ? diagnostic : undefined;
}

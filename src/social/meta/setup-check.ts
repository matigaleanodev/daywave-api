import { createGraphClient } from './graph.ts';

/**
 * Permisos que necesita el token de página para publicar y reconciliar en Instagram (Facebook
 * Login) y en la página de Facebook.
 */
export const REQUIRED_META_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_read_user_content',
  'pages_manage_posts',
  'instagram_basic',
  'instagram_content_publish',
] as const;

const toIso = (seconds: unknown) =>
  typeof seconds === 'number' && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;

function granted(
  scopes: string[],
  granular: { scope?: unknown; target_ids?: unknown }[],
  scope: string,
  target: string,
) {
  const entry = granular.find((item) => item.scope === scope);
  if (!entry) return scopes.includes(scope);
  // Sin target_ids el permiso alcanza a todos los activos.
  return !Array.isArray(entry.target_ids) || entry.target_ids.includes(target);
}

/**
 * Inspecciona el token de página con /debug_token usando el token de app (`{app-id}|{secret}`),
 * como exige Meta. El informe no incluye ningún token.
 */
export async function inspectMetaToken(input: {
  appId: string;
  appSecret: string;
  inputToken: string;
  pageId: string;
  instagramUserId: string;
  fetch?: typeof fetch;
  version?: string;
}) {
  const graph = createGraphClient({
    accessToken: `${input.appId}|${input.appSecret}`,
    ...(input.fetch && { fetch: input.fetch }),
    ...(input.version && { version: input.version }),
  });
  const body = await graph.get('debug_token', { input_token: input.inputToken });
  const data = (body.data ?? {}) as Record<string, unknown>;
  const scopes = Array.isArray(data.scopes) ? data.scopes.filter((s) => typeof s === 'string') : [];
  const granular = Array.isArray(data.granular_scopes)
    ? (data.granular_scopes as { scope?: unknown; target_ids?: unknown }[])
    : [];
  const missingScopes = REQUIRED_META_SCOPES.filter((scope) => !scopes.includes(scope));
  const report = {
    valid: data.is_valid === true,
    appMatches: data.app_id === input.appId,
    type: typeof data.type === 'string' ? data.type : null,
    expiresAt: toIso(data.expires_at),
    dataAccessExpiresAt: toIso(data.data_access_expires_at),
    missingScopes,
    pageGranted: granted(scopes, granular, 'pages_manage_posts', input.pageId),
    instagramGranted: granted(scopes, granular, 'instagram_content_publish', input.instagramUserId),
  };
  return {
    ...report,
    ok:
      report.valid &&
      report.appMatches &&
      missingScopes.length === 0 &&
      report.pageGranted &&
      report.instagramGranted,
  };
}

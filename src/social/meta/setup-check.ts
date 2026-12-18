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

const KNOWN_TOKEN_TYPES = ['PAGE', 'USER', 'APP', 'SYSTEM_USER'];
const PUBLISH_TASK = 'CREATE_CONTENT';

/**
 * Lo que ningún chequeo de solo lectura puede probar: solo una publicación real lo demuestra.
 */
export const UNVERIFIABLE_WITHOUT_PUBLISHING = [
  'Meta accepting a real write to the Page (POST /{page-id}/photos)',
  'Meta fetching the signed image URL',
  'content and account policy restrictions at publication time',
] as const;

/**
 * Inspecciona el token con /debug_token usando el token de app (`{app-id}|{secret}`), como exige
 * Meta. Con `requiredType: 'PAGE'` (Facebook) exige un token de Página, que corresponda a la Página
 * configurada, y comprueba la tarea de publicación si Meta la informa. El informe no incluye
 * ningún token y distingue lo comprobado de lo que solo una publicación real puede probar.
 */
export async function inspectMetaToken(input: {
  appId: string;
  appSecret: string;
  inputToken: string;
  pageId: string;
  instagramUserId: string;
  requiredType?: 'PAGE';
  now?: () => number;
  fetch?: typeof fetch;
  version?: string;
}) {
  const options = {
    ...(input.fetch && { fetch: input.fetch }),
    ...(input.version && { version: input.version }),
  };
  const graph = createGraphClient({ accessToken: `${input.appId}|${input.appSecret}`, ...options });
  const body = await graph.get('debug_token', { input_token: input.inputToken });
  const data = (body.data ?? {}) as Record<string, unknown>;
  const scopes = Array.isArray(data.scopes) ? data.scopes.filter((s) => typeof s === 'string') : [];
  const granular = Array.isArray(data.granular_scopes)
    ? (data.granular_scopes as { scope?: unknown; target_ids?: unknown }[])
    : [];
  const missingScopes = REQUIRED_META_SCOPES.filter((scope) => !scopes.includes(scope));
  const rawType = typeof data.type === 'string' ? data.type.toUpperCase() : null;
  const type = rawType === null ? null : KNOWN_TOKEN_TYPES.includes(rawType) ? rawType : 'UNKNOWN';
  const valid = data.is_valid === true;
  const expiresAt = toIso(data.expires_at);
  const now = (input.now ?? Date.now)();
  const expired = expiresAt !== null && Date.parse(expiresAt) <= now;
  const typeOk = input.requiredType === undefined || type === input.requiredType;
  // Un token de Página trae el ID de su Página en `profile_id`; uno de usuario no lo trae.
  const pageMatches =
    type === 'PAGE'
      ? typeof data.profile_id === 'string'
        ? data.profile_id === input.pageId
        : null
      : null;
  const pageGranted = granted(scopes, granular, 'pages_manage_posts', input.pageId);
  const instagramGranted = granted(
    scopes,
    granular,
    'instagram_content_publish',
    input.instagramUserId,
  );

  // Tareas de la Página (solo Facebook): Meta puede no informarlas; entonces no se verifican.
  let tasks: string[] | null = null;
  if (input.requiredType === 'PAGE' && type === 'PAGE' && valid) {
    try {
      const page = await createGraphClient({
        accessToken: input.inputToken,
        appSecret: input.appSecret,
        ...options,
      }).get(input.pageId, { fields: 'tasks' });
      if (Array.isArray(page.tasks)) tasks = page.tasks.filter((t) => typeof t === 'string');
    } catch {
      tasks = null;
    }
  }
  const tasksOk = tasks === null || tasks.includes(PUBLISH_TASK);

  const problems: string[] = [];
  const explain: string[] = [];
  const problem = (code: string, text: string) => {
    problems.push(code);
    explain.push(text);
  };
  if (!valid) problem('TOKEN_INVALID', 'Meta reports the token as not valid.');
  if (expired) problem('TOKEN_EXPIRED', 'The token has expired.');
  if (data.app_id !== input.appId) problem('APP_MISMATCH', 'The token belongs to another app.');
  if (!typeOk) {
    problem(
      'TOKEN_TYPE_NOT_PAGE',
      `Facebook publishes as the Page and needs a PAGE access token; the configured token is of type ${type ?? 'UNKNOWN'}.`,
    );
  }
  if (pageMatches === false) {
    problem('TOKEN_PAGE_MISMATCH', 'The Page token belongs to a different Page than configured.');
  }
  if (missingScopes.length > 0) problem('MISSING_SCOPES', 'The token lacks required permissions.');
  if (!pageGranted) problem('PAGE_NOT_GRANTED', 'pages_manage_posts is not granted for this Page.');
  if (!instagramGranted) {
    problem('INSTAGRAM_NOT_GRANTED', 'instagram_content_publish is not granted for this account.');
  }
  if (!tasksOk) {
    problem('PAGE_TASK_MISSING', `The Page does not grant the ${PUBLISH_TASK} task to this token.`);
  }

  const verified = ['token validity', 'token expiry', 'token app', 'token permissions'];
  if (type !== null) verified.push('token type');
  if (pageMatches !== null) verified.push('token Page');
  if (tasks !== null) verified.push('Page tasks');
  const report = {
    valid,
    appMatches: data.app_id === input.appId,
    type,
    expiresAt,
    dataAccessExpiresAt: toIso(data.data_access_expires_at),
    missingScopes,
    pageGranted,
    instagramGranted,
    pageMatches,
    tasks,
    problems,
    ...(explain.length > 0 && { explanation: explain.join(' ') }),
    checks: {
      verified,
      // Lo que Meta no informó en este momento y, además, todo lo que solo prueba publicar.
      unverifiable: [
        ...(pageMatches === null && type === 'PAGE'
          ? ['token Page (profile_id not reported)']
          : []),
        ...(tasks === null && input.requiredType === 'PAGE' ? ['Page tasks (not reported)'] : []),
        ...UNVERIFIABLE_WITHOUT_PUBLISHING,
      ],
    },
  };
  return { ...report, ok: problems.length === 0 };
}

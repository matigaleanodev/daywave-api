import { PARAMETER_KEYS, parameterName, type ParameterStore } from './parameters.ts';
import { syncSeededToken, type SyncOptions, type SyncResult } from './spotify-secrets-sync.ts';

/**
 * Sincroniza las credenciales de Meta (Facebook e Instagram) y de Threads desde los secretos del
 * entorno `secrets` de GitHub hacia Parameter Store. Cada grupo es todo o nada y es independiente:
 * un grupo sin ningún secreto se saltea (permite habilitar un canal antes que otro); un grupo a
 * medias aborta sin escribir nada. El token de Threads lo renueva la Lambda social, así que se
 * siembra con huella, igual que el refresh token de Spotify. Nunca se registran valores.
 */
export const META_GITHUB_INPUT_NAMES = {
  meta: [
    'META_APP_ID',
    'META_APP_SECRET',
    'META_PAGE_ID',
    'META_PAGE_ACCESS_TOKEN',
    'META_INSTAGRAM_USER_ID',
  ],
  threads: ['THREADS_USER_ID', 'THREADS_ACCESS_TOKEN'],
} as const;

type Group = keyof typeof META_GITHUB_INPUT_NAMES;
type InputName = (typeof META_GITHUB_INPUT_NAMES)[Group][number];
export type MetaRawSecrets = Partial<Record<InputName, string | undefined>>;

export type MetaSyncResult = SyncResult | { name: Group; action: 'skipped' };

/** Faltan secretos o tienen un formato inválido: no se escribe nada. Solo nombres, nunca valores. */
export class InvalidSecretsError extends Error {
  readonly invalid: string[];

  constructor(invalid: string[]) {
    super(`Missing, empty or malformed secrets: ${invalid.join(', ')}. Nothing was written.`);
    this.name = 'InvalidSecretsError';
    this.invalid = invalid;
  }
}

export const metaParameterNames = (prefix: string) => ({
  metaAppId: parameterName(prefix, PARAMETER_KEYS.metaAppId),
  metaAppSecret: parameterName(prefix, PARAMETER_KEYS.metaAppSecret),
  metaPageId: parameterName(prefix, PARAMETER_KEYS.metaPageId),
  metaPageAccessToken: parameterName(prefix, PARAMETER_KEYS.metaPageAccessToken),
  metaInstagramUserId: parameterName(prefix, PARAMETER_KEYS.metaInstagramUserId),
  threadsUserId: parameterName(prefix, PARAMETER_KEYS.threadsUserId),
  threadsAccessToken: parameterName(prefix, PARAMETER_KEYS.threadsAccessToken),
  threadsAccessTokenSeed: parameterName(prefix, PARAMETER_KEYS.threadsAccessTokenSeed),
});

const NUMERIC_ID = /^\d{1,32}$/;
const OPAQUE = /^\S{1,4096}$/;
const FORMAT: Record<InputName, RegExp> = {
  META_APP_ID: NUMERIC_ID,
  META_APP_SECRET: OPAQUE,
  META_PAGE_ID: NUMERIC_ID,
  META_PAGE_ACCESS_TOKEN: OPAQUE,
  META_INSTAGRAM_USER_ID: NUMERIC_ID,
  THREADS_USER_ID: NUMERIC_ID,
  THREADS_ACCESS_TOKEN: OPAQUE,
};

/** Recorta y valida los dos grupos antes de tocar Parameter Store. */
function validate(raw: MetaRawSecrets) {
  const value = (name: InputName) => raw[name]?.trim() ?? '';
  const invalid: string[] = [];
  const configured = new Set<Group>();
  for (const group of Object.keys(META_GITHUB_INPUT_NAMES) as Group[]) {
    const secrets = META_GITHUB_INPUT_NAMES[group];
    if (secrets.every((name) => value(name) === '')) continue;
    configured.add(group);
    invalid.push(...secrets.filter((name) => !FORMAT[name].test(value(name))));
  }
  if (invalid.length > 0) throw new InvalidSecretsError(invalid);
  return { configured, value };
}

/** Idempotente: solo escribe lo que difiere. */
export async function syncMetaSecrets(
  store: ParameterStore,
  prefix: string,
  raw: MetaRawSecrets,
  options: SyncOptions & {
    putAppId(name: string, value: string): Promise<void>;
    requireAll?: boolean;
    replaceThreadsAuthorization?: boolean;
  },
): Promise<MetaSyncResult[]> {
  const { configured, value } = validate(raw);
  if (options.requireAll && configured.size !== Object.keys(META_GITHUB_INPUT_NAMES).length) {
    throw new InvalidSecretsError(
      (Object.keys(META_GITHUB_INPUT_NAMES) as Group[])
        .filter((group) => !configured.has(group))
        .flatMap((group) => [...META_GITHUB_INPUT_NAMES[group]]),
    );
  }
  const names = metaParameterNames(prefix);
  const current = await store.getMany(Object.values(names));
  const results: MetaSyncResult[] = [];
  const existingToken = current.get(names.threadsAccessToken);
  const existingUser = current.get(names.threadsUserId);
  const preserveThreadsToken =
    existingToken !== undefined &&
    existingToken !== value('THREADS_ACCESS_TOKEN') &&
    !options.replaceThreadsAuthorization;
  if (
    configured.has('threads') &&
    preserveThreadsToken &&
    existingUser !== undefined &&
    existingUser !== value('THREADS_USER_ID')
  ) {
    throw new InvalidSecretsError(['THREADS_USER_ID']);
  }

  const plain = async (name: string, secret: string) => {
    const existing = current.get(name);
    if (existing === secret) return results.push({ name, action: 'unchanged' });
    await store.put(name, secret);
    return results.push({ name, action: existing === undefined ? 'created' : 'updated' });
  };

  if (configured.has('meta')) {
    // Los identificadores antes que el token: un token nuevo nunca convive con ids viejos.
    const appId = value('META_APP_ID');
    const existingAppId = current.get(names.metaAppId);
    if (existingAppId !== appId) await options.putAppId(names.metaAppId, appId);
    results.push({
      name: names.metaAppId,
      action:
        existingAppId === undefined ? 'created' : existingAppId === appId ? 'unchanged' : 'updated',
    });
    await plain(names.metaPageId, value('META_PAGE_ID'));
    await plain(names.metaInstagramUserId, value('META_INSTAGRAM_USER_ID'));
    await plain(names.metaAppSecret, value('META_APP_SECRET'));
    await plain(names.metaPageAccessToken, value('META_PAGE_ACCESS_TOKEN'));
  } else {
    results.push({ name: 'meta', action: 'skipped' });
  }

  if (configured.has('threads')) {
    await plain(names.threadsUserId, value('THREADS_USER_ID'));
    // Una sincronización ordinaria nunca puede escribir sobre otro token vigente.
    // Cubre también una huella incompleta y un historial truncado por Parameter Store.
    if (preserveThreadsToken) {
      results.push({ name: names.threadsAccessToken, action: 'kept-rotated' });
    } else {
      results.push(
        await syncSeededToken(
          store,
          { token: names.threadsAccessToken, seed: names.threadsAccessTokenSeed },
          value('THREADS_ACCESS_TOKEN'),
          current,
          options,
        ),
      );
    }
  } else {
    results.push({ name: 'threads', action: 'skipped' });
  }
  return results;
}

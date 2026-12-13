// Sincroniza las credenciales de Meta (Facebook e Instagram) y Threads hacia Parameter Store. Lo usa
// el workflow sync-secrets.yml con los secretos del entorno `secrets` de GitHub y el rol OIDC
// `tracks365-secrets`. Nunca imprime valores: solo el nombre de cada parámetro y la acción.
// Ver src/config/meta-secrets-sync.ts.
import { SSMClient } from '@aws-sdk/client-ssm';
import { REGION, SSM_PREFIX } from '../infra/delivery.ts';
import {
  InvalidSecretsError,
  META_GITHUB_INPUT_NAMES,
  syncMetaSecrets,
} from '../src/config/meta-secrets-sync.ts';
import { SsmParameterStore } from '../src/config/parameters.ts';

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REF !== 'refs/heads/main') {
  console.error('La sincronización de Meta y Threads solo corre en GitHub Actions desde main.');
  process.exit(1);
}

try {
  const store = new SsmParameterStore(new SSMClient({ region: REGION }));
  const names = Object.values(META_GITHUB_INPUT_NAMES).flat();
  const results = await syncMetaSecrets(
    store,
    SSM_PREFIX,
    Object.fromEntries(names.map((name) => [name, process.env[name]])),
    {
      putAppId: (name, value) => store.put(name, value, 'String'),
      requireAll: true,
      replaceThreadsAuthorization: process.env.REPLACE_THREADS_AUTHORIZATION === 'true',
      tokenHistory: (name) => store.history(name),
    },
  );
  for (const { name, action } of results) console.log(`${name}: ${action}`);
} catch (error) {
  if (error instanceof InvalidSecretsError) {
    console.error(error.message);
    process.exit(1);
  }
  // Solo el tipo de error y el estado HTTP: un mensaje de validación de AWS podría citar el valor.
  const { name = 'Error', $metadata } = error as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
  };
  console.error(`La sincronización falló: ${name} (HTTP ${$metadata?.httpStatusCode ?? '-'})`);
  process.exit(1);
}

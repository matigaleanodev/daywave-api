import { fromIni } from '@aws-sdk/credential-provider-ini';
import type { AdminTransport } from './editorial-requests.ts';
import { createSignedAdminClient } from './signed-client.ts';

/** Seleccionar el perfil explícito evita tomar las credenciales ambientales de otra tarea. */
export function editorialApiTransport(env: NodeJS.ProcessEnv, region: string): AdminTransport {
  return (request) => {
    if (!env.AWS_PROFILE) throw new Error('Indicar un AWS_PROFILE autorizado');
    return createSignedAdminClient({
      origin: env.ADMIN_API_URL ?? '',
      region,
      credentials: fromIni({ profile: env.AWS_PROFILE }),
    })(request);
  };
}

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoCatalogRepository } from '../catalog/dynamo-repository.ts';
import {
  PARAMETER_KEYS,
  readParameters,
  SsmParameterStore,
  type ParameterStore,
} from '../config/parameters.ts';
import { DynamoEditorialStore } from '../editorial/dynamo-store.ts';
import type { PlaybackResolver } from '../links/playback.ts';
import { createCachedResolver, type CachedResolver } from '../links/resolution-cache.ts';
import { createSpotifyPlaybackResolver } from '../links/spotify-link-provider.ts';
import type { HttpDependencies, HttpPolicy } from '../shared/resilient-fetch.ts';
import { TimeBudgetExhaustedError } from '../shared/time-budget.ts';
import { createClientCredentialsProvider } from '../spotify/auth.ts';
import { createPlaybackSource, ownLinkOf, type PlaybackSource } from './playback.ts';

/** Un pedido público no espera reintentos: un intento corto y, si falla, 503 genérico. */
export const PLAYBACK_HTTP_POLICY: HttpPolicy = {
  timeoutMs: 1_500,
  maxRetries: 0,
  baseDelayMs: 0,
  maxDelayMs: 0,
  maxRetryAfterMs: 0,
};
/** Tiempo total de una resolución (token y búsquedas), dentro de los 10 s de la Lambda. */
export const PLAYBACK_DEADLINE_MS = 6_000;

class PlaybackDeadlineExceeded extends TimeBudgetExhaustedError {}

/**
 * Corta la resolución si la próxima solicitud no termina antes del plazo: así varias búsquedas
 * lentas no agotan la Lambda. El corte se informa como `timeout` y no se cachea.
 */
export function withDeadline(
  resolver: PlaybackResolver,
  {
    deadlineMs = PLAYBACK_DEADLINE_MS,
    requestMs = PLAYBACK_HTTP_POLICY.timeoutMs,
    now = Date.now,
  } = {},
): PlaybackResolver {
  return {
    async resolve(query, scope) {
      const deadline = now() + deadlineMs;
      try {
        return await resolver.resolve(query, {
          beforeRequest: () => {
            if (now() + requestMs > deadline) {
              throw new PlaybackDeadlineExceeded(
                'playback resolution',
                requestMs,
                deadline - now(),
              );
            }
            scope?.beforeRequest?.();
          },
        });
      } catch (error) {
        if (error instanceof PlaybackDeadlineExceeded) return { kind: 'error', error: 'timeout' };
        throw error;
      }
    },
  };
}

/**
 * Resolvedor cacheado con Client Credentials. Las credenciales se leen de Parameter Store en el
 * primer pedido de reproducción (no al arrancar) y quedan en memoria; si faltan o la lectura falla
 * devuelve `null` (503) y vuelve a intentar en el pedido siguiente. Nunca se registran.
 */
export function lazyCachedResolver(
  env: NodeJS.ProcessEnv,
  store: () => ParameterStore = () => new SsmParameterStore(new SSMClient({})),
  http: HttpDependencies = {},
): () => Promise<CachedResolver | null> {
  let loading: Promise<CachedResolver | null> | undefined;
  return () => {
    loading ??= load().then((resolver) => {
      if (!resolver) loading = undefined;
      return resolver;
    });
    return loading;
  };

  async function load(): Promise<CachedResolver | null> {
    const prefix = env.SSM_PARAMETER_PREFIX;
    if (!prefix) return null;
    try {
      const parameters = await readParameters(store(), prefix, [
        PARAMETER_KEYS.spotifyClientId,
        PARAMETER_KEYS.spotifyClientSecret,
      ]);
      const tokens = createClientCredentialsProvider({
        clientId: parameters.require(PARAMETER_KEYS.spotifyClientId),
        clientSecret: parameters.require(PARAMETER_KEYS.spotifyClientSecret),
        policy: PLAYBACK_HTTP_POLICY,
        http,
      });
      return createCachedResolver({
        resolver: withDeadline(
          createSpotifyPlaybackResolver({ tokens, policy: PLAYBACK_HTTP_POLICY, http }),
        ),
      });
    } catch (error) {
      // Solo el tipo de error: el mensaje del SDK o del parámetro no sale a los logs.
      console.error(
        JSON.stringify({
          event: 'playback-credentials-unavailable',
          name: error instanceof Error ? error.name : typeof error,
        }),
      );
      return null;
    }
  }
}

/** Fuente de reproducción de la tabla desplegada. Sin tabla (local, fixtures) no hay ninguna. */
export function createPlaybackSourceFromEnv(env: NodeJS.ProcessEnv): PlaybackSource | undefined {
  const tableName = env.TRACKS_TABLE_NAME;
  if (!tableName) return undefined;
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const links = new DynamoEditorialStore(client, tableName);
  return createPlaybackSource({
    catalog: new DynamoCatalogRepository(client, tableName),
    readLink: async (recordingId) =>
      ownLinkOf((await links.get('LINK', `spotify#${recordingId}`))?.data),
    resolver: lazyCachedResolver(env),
  });
}

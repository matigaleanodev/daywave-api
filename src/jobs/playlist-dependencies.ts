import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoCatalogRepository } from '../catalog/dynamo-repository.ts';
import {
  PARAMETER_KEYS,
  parameterName,
  readParameters,
  SsmParameterStore,
  type ParameterStore,
} from '../config/parameters.ts';
import { createRotationPersister } from '../config/spotify-secrets-sync.ts';
import { DynamoEditorialStore } from '../editorial/dynamo-store.ts';
import { createExtraReader } from '../editorial/extra-reader.ts';
import { createSpotifyPlaybackResolver } from '../links/spotify-link-provider.ts';
import { DynamoPlaylistState } from '../playlist/dynamo-state.ts';
import { createExtraPlaylistSource } from '../playlist/extras.ts';
import { createEditionResolver } from '../playlist/resolve-edition.ts';
import type { SyncDependencies } from '../playlist/sync.ts';
import { createRefreshTokenProvider } from '../spotify/auth.ts';
import { createSpotifyPlaylistClient } from '../spotify/playlist-client.ts';
import { createTrackRepository } from '../tracks/create-repository.ts';

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Environment variable ${name} is required`);
  return value;
}

/**
 * Dependencias reales de la sincronización de la playlist (cuenta propietaria de Spotify). Las
 * ediciones se resuelven bajo demanda con el catálogo y el `LINK` propios: nada de Spotify se lee
 * de la tabla ni se escribe en ella.
 */
export async function createPlaylistDependencies(
  env: NodeJS.ProcessEnv,
  store: ParameterStore = new SsmParameterStore(new SSMClient({})),
): Promise<SyncDependencies> {
  const prefix = requiredEnv(env, 'SSM_PARAMETER_PREFIX');
  const tableName = requiredEnv(env, 'TRACKS_TABLE_NAME');
  const parameters = await readParameters(store, prefix, [
    PARAMETER_KEYS.spotifyClientId,
    PARAMETER_KEYS.spotifyClientSecret,
    PARAMETER_KEYS.spotifyRefreshToken,
  ]);

  const persistRotated = createRotationPersister(
    store,
    parameterName(prefix, PARAMETER_KEYS.spotifyRefreshToken),
    parameters.require(PARAMETER_KEYS.spotifyRefreshToken),
  );
  const tokens = createRefreshTokenProvider({
    clientId: parameters.require(PARAMETER_KEYS.spotifyClientId),
    clientSecret: parameters.require(PARAMETER_KEYS.spotifyClientSecret),
    refreshToken: parameters.require(PARAMETER_KEYS.spotifyRefreshToken),
    // Única escritura posible fuera de `syncPlaylists`, también en dry-run: guardar en Parameter
    // Store el refresh token que Spotify rotó (descartarlo podría invalidar la autorización).
    // `put` se invoca solo ante rotación; nunca modifica playlists ni registros de sincronización.
    // Si otro proceso ya reemplazó el parámetro (sincronización o reautorización), no lo pisa: esta
    // instancia caliente partió de un token viejo.
    onRefreshTokenRotated: async (token) => {
      if (!(await persistRotated(token))) {
        console.warn(JSON.stringify({ event: 'refresh-token-superseded' }));
      }
    },
  });
  const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const editorial = new DynamoEditorialStore(documentClient, tableName);
  return {
    tracks: createTrackRepository(env, new Date()),
    // Solo lectura de la partición EXTRA: la playlist nunca crea ni modifica extraordinarias.
    extras: createExtraPlaylistSource(createExtraReader(editorial)),
    state: new DynamoPlaylistState(documentClient, tableName),
    playlists: createSpotifyPlaylistClient({ tokens }),
    // Solo lectura del catálogo y de los `LINK`; la búsqueda usa el mismo token de la cuenta.
    resolveEdition: createEditionResolver({
      catalog: new DynamoCatalogRepository(documentClient, tableName),
      store: editorial,
      resolver: createSpotifyPlaybackResolver({ tokens }),
    }),
    now: () => new Date(),
  };
}

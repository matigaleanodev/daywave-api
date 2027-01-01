/**
 * Dependencias reales de la Lambda social. Solo lee `TRACK`, `EXTRA` y `DIST`, y solo escribe
 * `DIST`. Las credenciales se leen de Parameter Store recién cuando un canal habilitado las usa,
 * así un canal sin configurar no afecta a los demás.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  MissingParameterError,
  PARAMETER_KEYS,
  parameterName,
  readParameters,
  SsmParameterStore,
} from '../config/parameters.ts';
import { DynamoEditorialStore } from '../editorial/dynamo-store.ts';
import { createExtraReader } from '../editorial/extra-reader.ts';
import { join } from 'node:path';
import { createRotationPersister } from '../config/spotify-secrets-sync.ts';
import { createEditionCoverFetcher, type FetchEditionCover } from '../social/art/cover-fetch.ts';
import { loadSocialArtRendererFromDisk } from '../social/art/resvg-renderer.ts';
import { SITE_ORIGIN } from '../social/edition.ts';
import { createSocialComposer, type SocialImageHost } from '../social/composer.ts';
import { createFacebookChannel, createInstagramChannel } from '../social/meta/channels.ts';
import { createGraphClient, type GraphClient } from '../social/meta/graph.ts';
import { lazyChannelClient, parseSocialChannels } from '../social/channels.ts';
import { createDynamoDistributionStore } from '../social/dynamo-store.ts';
import type { RunDependencies } from '../social/run.ts';
import { createThreadsClient } from '../social/threads/client.ts';
import { currentThreadsToken, type ThreadsTokenStore } from '../social/threads-token.ts';
import type { SocialChannel, SocialChannelClient, SocialComposer } from '../social/types.ts';
import { DynamoTrackRepository } from '../tracks/dynamo-repository.ts';

/** Cuenta oficial en Instagram y Threads (footer de la web). Facebook se verifica por id de página. */
export const OFFICIAL_SOCIAL_USERNAME = 'daywave365';

export interface SocialEnvironment {
  TRACKS_TABLE_NAME?: string;
  SSM_PARAMETER_PREFIX?: string;
  AWS_REGION?: string;
  /** Canales habilitados, separados por comas. Vacío = ninguno. */
  SOCIAL_CHANNELS?: string;
  /** Carpeta con `index_bg.wasm` y `fonts/` (en la Lambda, la raíz del paquete). */
  SOCIAL_ART_DIR?: string;
  LAMBDA_TASK_ROOT?: string;
}

export interface SocialDependencyOptions {
  /** Donde se suben las imágenes para que Meta las descargue. Sin host, nada se publica. */
  imageHost?: SocialImageHost;
  renderer?: Parameters<typeof createSocialComposer>[0]['renderer'];
  /** Tapa del disco para la funda (por defecto, `/art/...` del sitio). `null`: sin tapa. */
  cover?: FetchEditionCover | null;
  renewThreadsToken?: boolean;
}

/** Sin host de imágenes ningún canal puede publicar: queda bloqueado localmente y se corrige. */
const IMAGE_HOST_MISSING: SocialComposer = {
  compose: () => Promise.resolve({ ok: false, reason: 'IMAGE_HOST_NOT_CONFIGURED' }),
};

/** Lectura y escritura del token de Threads; no pisa un valor que otro proceso haya cambiado. */
function ssmThreadsTokenStore(ssm: SSMClient, prefix: string): ThreadsTokenStore {
  const name = parameterName(prefix, PARAMETER_KEYS.threadsAccessToken);
  let persist: ((rotated: string) => Promise<boolean>) | undefined;
  return {
    async read() {
      const { Parameter } = await ssm.send(
        new GetParameterCommand({ Name: name, WithDecryption: true }),
      );
      const value = Parameter?.Value?.trim();
      if (!value) throw new MissingParameterError(name);
      persist = createRotationPersister(new SsmParameterStore(ssm), name, value);
      return { accessToken: value, updatedAt: Parameter?.LastModifiedDate ?? new Date(0) };
    },
    async write(accessToken) {
      if (!persist) throw new Error('Threads token was not read');
      if (!(await persist(accessToken))) {
        const error = new Error('Threads token was replaced meanwhile');
        error.name = 'TokenReplaced';
        throw error;
      }
    },
  };
}

export function createSocialDependencies(
  env: SocialEnvironment,
  options: SocialDependencyOptions = {},
): RunDependencies {
  const tableName = env.TRACKS_TABLE_NAME;
  const prefix = env.SSM_PARAMETER_PREFIX;
  if (!tableName || !prefix) throw new Error('Missing social job configuration');
  const enabled = parseSocialChannels(env.SOCIAL_CHANNELS);

  const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({ region: env.AWS_REGION }));
  const ssm = new SSMClient({ region: env.AWS_REGION });
  const parameters = new SsmParameterStore(ssm);
  const now = () => new Date();

  let meta: Promise<GraphClient> | undefined;
  const loadMeta = () =>
    (meta ??= (async () => {
      const { metaAppSecret, metaPageAccessToken } = PARAMETER_KEYS;
      const read = await readParameters(parameters, prefix, [metaAppSecret, metaPageAccessToken]);
      return createGraphClient({
        accessToken: read.require(metaPageAccessToken),
        appSecret: read.require(metaAppSecret),
      });
    })().catch((error: unknown) => {
      meta = undefined;
      throw error;
    }));

  const loaders: Record<SocialChannel, () => Promise<SocialChannelClient>> = {
    instagram: async () => {
      const { metaInstagramUserId } = PARAMETER_KEYS;
      const read = await readParameters(parameters, prefix, [metaInstagramUserId]);
      return createInstagramChannel({
        graph: await loadMeta(),
        instagramUserId: read.require(metaInstagramUserId),
        expectedUsername: OFFICIAL_SOCIAL_USERNAME,
      });
    },
    facebook: async () => {
      const { metaPageId, metaInstagramUserId } = PARAMETER_KEYS;
      const read = await readParameters(parameters, prefix, [metaPageId, metaInstagramUserId]);
      return createFacebookChannel({
        graph: await loadMeta(),
        pageId: read.require(metaPageId),
        ...(read.optional(metaInstagramUserId) && {
          instagramUserId: read.optional(metaInstagramUserId)!,
        }),
      });
    },
    threads: async () => {
      const username = OFFICIAL_SOCIAL_USERNAME;
      const { threadsUserId } = PARAMETER_KEYS;
      const userId = (await readParameters(parameters, prefix, [threadsUserId])).require(
        threadsUserId,
      );
      const store = ssmThreadsTokenStore(ssm, prefix);
      if (options.renewThreadsToken === false) {
        const { accessToken } = await store.read();
        return createThreadsClient({ accessToken, userId, username });
      }
      const token = await currentThreadsToken({
        now,
        store,
        refresh: (accessToken) =>
          createThreadsClient({ accessToken, userId, username }).refreshAccessToken(),
      });
      if (token.refreshed || token.refreshError) {
        const log = token.refreshError ? console.error : console.log;
        log(
          JSON.stringify({
            event: 'social-token',
            channel: 'threads',
            refreshed: token.refreshed,
            ...(token.refreshError && { refreshError: token.refreshError }),
          }),
        );
      }
      return createThreadsClient({ accessToken: token.accessToken, userId, username });
    },
  };

  const artDir = env.SOCIAL_ART_DIR ?? env.LAMBDA_TASK_ROOT ?? '.';
  const composer = options.imageHost
    ? createSocialComposer({
        host: options.imageHost,
        renderer:
          options.renderer ??
          (() =>
            loadSocialArtRendererFromDisk({
              wasmPath: join(artDir, 'index_bg.wasm'),
              fontsDir: join(artDir, 'fonts'),
            })),
        ...(options.cover !== null && {
          cover: options.cover ?? createEditionCoverFetcher({ origin: SITE_ORIGIN }),
        }),
      })
    : IMAGE_HOST_MISSING;

  return {
    now,
    store: createDynamoDistributionStore(dynamo, tableName),
    composer,
    repository: new DynamoTrackRepository(dynamo, tableName),
    extras: createExtraReader(new DynamoEditorialStore(dynamo, tableName)),
    clients: enabled.map((channel) => lazyChannelClient(channel, loaders[channel])),
  };
}

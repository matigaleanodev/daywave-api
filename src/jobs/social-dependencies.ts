/**
 * Dependencias reales de la Lambda social. Solo lee `TRACK`, `EXTRA` y `DIST`, y solo escribe
 * `DIST`. Las credenciales se leen de Parameter Store recién cuando un canal habilitado las usa,
 * así un canal sin configurar no afecta a los demás.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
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
import { lazyChannelClient, parseSocialChannels } from '../social/channels.ts';
import { createDynamoDistributionStore } from '../social/dynamo-store.ts';
import type { RunDependencies } from '../social/run.ts';
import { createThreadsClient } from '../social/threads/client.ts';
import { currentThreadsToken, type ThreadsTokenStore } from '../social/threads-token.ts';
import type { SocialChannel, SocialChannelClient, SocialComposer } from '../social/types.ts';
import { DynamoTrackRepository } from '../tracks/dynamo-repository.ts';

export interface SocialEnvironment {
  TRACKS_TABLE_NAME?: string;
  SSM_PARAMETER_PREFIX?: string;
  AWS_REGION?: string;
  /** Canales habilitados, separados por comas. Vacío = ninguno. */
  SOCIAL_CHANNELS?: string;
  /** Usuario esperado del perfil de Threads (no es secreto). */
  SOCIAL_THREADS_USERNAME?: string;
}

/** Hasta que el compositor de texto e imagen esté cableado, ningún canal puede publicar. */
const UNWIRED_COMPOSER: SocialComposer = {
  compose: () => Promise.resolve({ ok: false, reason: 'NOT_WIRED' }),
};

function ssmThreadsTokenStore(ssm: SSMClient, prefix: string): ThreadsTokenStore {
  const name = parameterName(prefix, PARAMETER_KEYS.threadsAccessToken);
  return {
    async read() {
      const { Parameter } = await ssm.send(
        new GetParameterCommand({ Name: name, WithDecryption: true }),
      );
      const value = Parameter?.Value?.trim();
      if (!value) throw new MissingParameterError(name);
      return { accessToken: value, updatedAt: Parameter?.LastModifiedDate ?? new Date(0) };
    },
    async write(accessToken) {
      await ssm.send(
        new PutParameterCommand({
          Name: name,
          Value: accessToken,
          Type: 'SecureString',
          Overwrite: true,
        }),
      );
    },
  };
}

export function createSocialDependencies(env: SocialEnvironment): RunDependencies {
  const tableName = env.TRACKS_TABLE_NAME;
  const prefix = env.SSM_PARAMETER_PREFIX;
  if (!tableName || !prefix) throw new Error('Missing social job configuration');
  const enabled = parseSocialChannels(env.SOCIAL_CHANNELS);

  const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({ region: env.AWS_REGION }));
  const ssm = new SSMClient({ region: env.AWS_REGION });
  const parameters = new SsmParameterStore(ssm);
  const now = () => new Date();

  const loaders: Partial<Record<SocialChannel, () => Promise<SocialChannelClient>>> = {
    threads: async () => {
      const username = env.SOCIAL_THREADS_USERNAME?.trim();
      if (!username) throw new Error('Missing SOCIAL_THREADS_USERNAME');
      const { threadsUserId } = PARAMETER_KEYS;
      const userId = (await readParameters(parameters, prefix, [threadsUserId])).require(
        threadsUserId,
      );
      const token = await currentThreadsToken({
        now,
        store: ssmThreadsTokenStore(ssm, prefix),
        refresh: (accessToken) =>
          createThreadsClient({ accessToken, userId, username }).refreshAccessToken(),
      });
      if (token.refreshed || token.refreshError) {
        const log = token.refreshError ? console.error : console.log;
        log(
          JSON.stringify({
            event: 'social-token',
            channel: 'threads',
            ...token,
            accessToken: undefined,
          }),
        );
      }
      return createThreadsClient({ accessToken: token.accessToken, userId, username });
    },
  };
  const clients = enabled.map((channel) => {
    const load = loaders[channel];
    if (!load) throw new Error(`Social channel ${channel} is not available yet`);
    return lazyChannelClient(channel, load);
  });

  return {
    now,
    store: createDynamoDistributionStore(dynamo, tableName),
    composer: UNWIRED_COMPOSER,
    repository: new DynamoTrackRepository(dynamo, tableName),
    extras: createExtraReader(new DynamoEditorialStore(dynamo, tableName)),
    clients,
  };
}

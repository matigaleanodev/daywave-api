import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  PARAMETER_KEYS,
  parameterName,
  readParameters,
  SsmParameterStore,
} from '../src/config/parameters.ts';
import { createSocialDependencies } from '../src/jobs/social-dependencies.ts';
import { socialImageHostFrom } from '../src/jobs/social-handler.ts';
import { loadSocialArtRendererFromDisk } from '../src/social/art/resvg-renderer.ts';
import { SOCIAL_FONTS_DIR } from '../src/social/art/fonts.ts';
import { runSocialCli } from '../src/social/cli.ts';
import { createSocialComposer } from '../src/social/composer.ts';
import { inspectMetaToken } from '../src/social/meta/setup-check.ts';
import type { PrelaunchSample } from '../src/social/prelaunch.ts';
import { createScheduledGuard } from '../src/social/scheduled-guard.ts';
import {
  SOCIAL_CHANNELS,
  type SocialChannel,
  type SocialChannelClient,
} from '../src/social/types.ts';
import { DynamoTrackRepository } from '../src/tracks/dynamo-repository.ts';

async function main() {
  const argv = process.argv.slice(2);
  const {
    AWS_REGION,
    SSM_PARAMETER_PREFIX: prefix = '/tracks365',
    TRACKS_TABLE_NAME,
    SOCIAL_OUTPUT_DIR = '.tmp/social',
  } = process.env;
  const check = argv[0] === 'check';
  if (!TRACKS_TABLE_NAME && !check) throw new Error('TRACKS_TABLE_NAME is required');

  const env = {
    ...process.env,
    SSM_PARAMETER_PREFIX: prefix,
    TRACKS_TABLE_NAME: TRACKS_TABLE_NAME ?? 'unused',
    SOCIAL_CHANNELS: SOCIAL_CHANNELS.join(','),
  };
  const write = argv[0] === 'prelaunch' && argv[1] === 'publish' && argv.includes('--write');
  const renderer = () =>
    loadSocialArtRendererFromDisk({
      wasmPath: 'node_modules/@resvg/resvg-wasm/index_bg.wasm',
      fontsDir: SOCIAL_FONTS_DIR,
    });
  const imageHost = write ? socialImageHostFrom(process.env) : undefined;
  const deps = createSocialDependencies(env, {
    ...(imageHost && { imageHost }),
    renderer,
    renewThreadsToken: false,
  });
  const previewComposer = createSocialComposer({
    renderer,
    host: {
      async publish(key, bytes) {
        const path = join(SOCIAL_OUTPUT_DIR, key);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, bytes);
        return { url: path };
      },
    },
  });
  const ssm = new SSMClient({ region: AWS_REGION });
  function checkable(channel: SocialChannel): SocialChannelClient {
    const client = deps.clients.find((candidate) => candidate.channel === channel)!;
    return {
      ...client,
      async check() {
        const account = await client.check();
        if (channel === 'threads') {
          const required = ['threads_basic', 'threads_content_publish'];
          const missingScopes = required.filter((scope) => !account.permissions?.includes(scope));
          return { ...account, ok: missingScopes.length === 0, missingScopes };
        }
        const { metaAppId, metaAppSecret, metaPageAccessToken, metaPageId, metaInstagramUserId } =
          PARAMETER_KEYS;
        const read = await readParameters(new SsmParameterStore(ssm), prefix, [
          metaAppSecret,
          metaPageAccessToken,
          metaPageId,
          metaInstagramUserId,
        ]);
        const { Parameter } = await ssm.send(
          new GetParameterCommand({ Name: parameterName(prefix, metaAppId) }),
        );
        const appId = Parameter?.Value;
        if (Parameter?.Type !== 'String' || !appId || !/^\d+$/.test(appId)) {
          throw new Error('MetaAppIdMissingOrInvalid');
        }
        const inspected = await inspectMetaToken({
          appId,
          appSecret: read.require(metaAppSecret),
          inputToken: read.require(metaPageAccessToken),
          pageId: read.require(metaPageId),
          instagramUserId: read.require(metaInstagramUserId),
          // Facebook publica como la Página: exige un token de Página, no de usuario.
          ...(channel === 'facebook' && { requiredType: 'PAGE' as const }),
        });
        return { ...account, ...inspected };
      },
    };
  }
  const clients = {
    instagram: checkable('instagram'),
    threads: checkable('threads'),
    facebook: checkable('facebook'),
  };

  const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({ region: AWS_REGION }));
  const repository = new DynamoTrackRepository(dynamo, env.TRACKS_TABLE_NAME);
  const result = await runSocialCli(argv, {
    ...deps,
    sources: deps,
    clients,
    previewComposer,
    guard: createScheduledGuard({ repository, extras: deps.extras }),
    async readSample(path) {
      const sample = JSON.parse(await readFile(path, 'utf8')) as PrelaunchSample | null;
      if (!sample || typeof sample.note !== 'string') throw new Error('INVALID_SAMPLE');
      return sample;
    },
  });
  console.log(JSON.stringify(result, null, 2));
  if (
    Array.isArray(result) &&
    result.some((item) => item.ok === false || item.status === 'FAILED')
  ) {
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  const name = error instanceof Error ? error.name : 'Unknown';
  const message = error instanceof Error ? error.message : '';
  const safe =
    /^(?:Usage:|Unknown channel$|INVALID_|SAMPLE_IS_SCHEDULED$|--write needs|Invalid --at|TRACKS_TABLE_NAME is required$|MetaAppIdMissingOrInvalid$|Required parameter \/)/;
  console.error(safe.test(message) ? message : name);
  process.exitCode = 1;
}

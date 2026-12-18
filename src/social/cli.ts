import type { ChannelDependencies } from './distribute.ts';
import { dueEditions, SITE_ORIGIN, type EditionSources } from './edition.ts';
import {
  buildPrelaunchEdition,
  publishPrelaunch,
  type PrelaunchSample,
  type ScheduledGuard,
} from './prelaunch.ts';
import { reconcileChannel } from './reconcile.ts';
import {
  isSocialChannel,
  SOCIAL_CHANNELS,
  SocialRequestError,
  type SocialChannel,
  type SocialChannelClient,
  type SocialComposer,
} from './types.ts';

export interface SocialCliDependencies extends ChannelDependencies {
  previewComposer: SocialComposer;
  sources: EditionSources;
  guard: ScheduledGuard;
  clients: Record<SocialChannel, SocialChannelClient>;
  readSample(path: string): Promise<PrelaunchSample>;
}

const usage = 'Usage: social check|status|preview|prelaunch publish|reconcile|status';

export async function runSocialCli(argv: string[], deps: SocialCliDependencies): Promise<unknown> {
  const [command, ...args] = argv;
  const action = command === 'prelaunch' ? args.shift() : command;
  const allowed = {
    check: ['channel'],
    status: ['channel', 'prelaunch'],
    preview: ['channel', 'at'],
    publish: ['channel', 'id', 'format', 'sample', 'write'],
    reconcile: ['channel', 'id'],
  };
  if (
    !action ||
    !Object.hasOwn(allowed, action) ||
    (command === 'prelaunch'
      ? !['publish', 'reconcile', 'status'].includes(action)
      : !['check', 'status', 'preview'].includes(action))
  )
    throw new Error(usage);

  const options = new Map<string, string>();
  const selected = new Set<SocialChannel>();
  for (let index = 0; index < args.length; index++) {
    const option = args[index]!;
    const name = option.slice(2);
    if (!option.startsWith('--') || !allowed[action as keyof typeof allowed].includes(name)) {
      throw new Error(usage);
    }
    if (options.has(name)) throw new Error(usage);
    if (name === 'write' || name === 'prelaunch') {
      options.set(name, 'true');
      continue;
    }
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(usage);
    if (name === 'channel') {
      if (!isSocialChannel(value)) throw new Error('Unknown channel');
      selected.add(value);
    } else {
      options.set(name, value);
    }
  }
  const channels = SOCIAL_CHANNELS.filter((channel) => !selected.size || selected.has(channel));
  const errorName = (error: unknown) =>
    error instanceof SocialRequestError
      ? error.reason
      : error instanceof Error
        ? error.name
        : 'Unknown';
  /** Motivo sanitizado de Meta cuando el error lo trae: código, subcódigo y mensaje. */
  const diagnosticOf = (error: unknown) =>
    error instanceof SocialRequestError && error.diagnostic ? { diagnostic: error.diagnostic } : {};

  if (action === 'check') {
    return Promise.all(
      channels.map(async (channel) => {
        try {
          return { channel, ok: true, ...(await deps.clients[channel].check()) };
        } catch (error) {
          return { channel, ok: false, error: errorName(error), ...diagnosticOf(error) };
        }
      }),
    );
  }
  if (action === 'status') {
    const scope = command === 'prelaunch' || options.has('prelaunch') ? 'prelaunch' : 'official';
    return (await deps.store.list(scope))
      .filter(({ ref }) => channels.includes(ref.channel))
      .map(({ ref, ...record }) => ({ ...record, editionKey: ref.key, channel: ref.channel }));
  }
  if (action === 'preview') {
    const at = options.get('at');
    const now = at ? new Date(at) : deps.now();
    if (!Number.isFinite(now.getTime()) || (at && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(at))) {
      throw new Error('Invalid --at timestamp');
    }
    const items = await dueEditions(deps.sources, now);
    return Promise.all(
      items.flatMap((item) =>
        channels.map(async (channel) => ({
          key: item.key,
          channel,
          ...(item.ok
            ? await deps.previewComposer.compose(item.edition, channel)
            : { ok: false, reason: item.reason }),
        })),
      ),
    );
  }

  const id = options.get('id');
  if (!id || !/^[a-z][a-z0-9-]{2,39}$/.test(id)) throw new Error('INVALID_ID');
  const key = `pre_${id}`;
  if (action === 'reconcile') {
    const edition = { key, permalink: `${SITE_ORIGIN}/en#prelaunch-${id}` };
    return Promise.all(
      channels.map(async (channel) => {
        try {
          const client = deps.clients[channel];
          const result = await reconcileChannel(deps, client, edition, 'prelaunch');
          if (result.status !== 'POSTED') return result;
          const since = result.createdAt ?? result.updatedAt;
          const found = await client.findPublished(
            edition.permalink,
            new Date(Date.parse(since) - 600_000).toISOString(),
          );
          return { ...result, verified: found?.postId === result.postId };
        } catch (error) {
          return {
            key,
            channel,
            status: 'FAILED',
            error: errorName(error),
            ...diagnosticOf(error),
          };
        }
      }),
    );
  }

  const write = options.has('write');
  if (write && !selected.size) throw new Error('--write needs at least one --channel');
  const format = options.get('format');
  const sample = options.get('sample');
  if ((format !== 'daily' && format !== 'extra') || !sample) throw new Error(usage);
  const result = await buildPrelaunchEdition(deps, {
    id,
    format,
    sample: await deps.readSample(sample),
  });
  if (!result.ok) throw new Error(result.reason);
  if (write)
    return publishPrelaunch(
      deps,
      channels.map((channel) => deps.clients[channel]),
      result.edition,
    );
  return {
    dryRun: true,
    key,
    channels: await Promise.all(
      channels.map(async (channel) => ({
        channel,
        ...(await deps.previewComposer.compose(result.edition, channel)),
      })),
    ),
  };
}

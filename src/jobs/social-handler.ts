/**
 * Lambda de distribución en Instagram, Threads y Facebook. La dispara el Scheduler cada 15 min
 * (deshabilitado por defecto) o una invocación manual con `{ channel }` para un solo canal.
 * Cada par edición-canal se aísla; los registros no incluyen títulos ni textos.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { withTableProbe } from '../diagnostics/table-probe.ts';
import { S3SocialImageHost } from '../social/image-host/s3-image-host.ts';
import { distributeDue, type RunDependencies, type RunResult } from '../social/run.ts';
import { isSocialChannel } from '../social/types.ts';
import { createSocialDependencies } from './social-dependencies.ts';

export interface SocialJobEvent {
  scheduledTime?: string;
  channel?: string;
}

const NEEDS_ATTENTION = new Set(['BLOCKED', 'UNKNOWN', 'FAILED']);

/** Bloqueos, ambiguos, fallos inesperados y credenciales rechazadas van a error. */
const needsAttention = (result: RunResult) =>
  NEEDS_ATTENTION.has(result.status) || ('reason' in result && result.reason === 'AUTH');

function logLine(result: RunResult) {
  const line: Record<string, unknown> = {
    event: 'social',
    key: result.key,
    channel: result.channel,
    status: result.status,
  };
  if ('reason' in result && result.reason) line.reason = result.reason;
  if ('postId' in result && result.postId) line.postId = result.postId;
  if ('error' in result) line.error = result.error;
  if ('reconcileError' in result && result.reconcileError) {
    line.reconcileError = result.reconcileError;
  }
  return JSON.stringify(line);
}

export function createSocialHandler(dependencies: () => RunDependencies) {
  return async (event: SocialJobEvent = {}): Promise<RunResult[]> => {
    const scheduled = event.scheduledTime === undefined ? 0 : Date.parse(event.scheduledTime);
    if (!Number.isFinite(scheduled) || (event.channel && !isSocialChannel(event.channel))) {
      throw new Error('Invalid social job event');
    }
    const deps = dependencies();
    const clients = event.channel
      ? deps.clients.filter((client) => client.channel === event.channel)
      : deps.clients;
    const results = await distributeDue({ ...deps, clients });
    for (const result of results) {
      (needsAttention(result) ? console.error : console.log)(logLine(result));
    }
    if (results.some((result) => result.status === 'FAILED')) {
      throw new Error('Social distribution job failed');
    }
    return results;
  };
}

/** Bucket privado del stack; sin él, el compositor bloquea localmente y nada se publica. */
export function socialImageHostFrom(env: {
  SOCIAL_BUCKET?: string;
  SOCIAL_IMAGE_PREFIX?: string;
  AWS_REGION?: string;
}) {
  if (!env.SOCIAL_BUCKET) return undefined;
  return new S3SocialImageHost({
    client: new S3Client({ region: env.AWS_REGION }),
    bucket: env.SOCIAL_BUCKET,
    prefix: env.SOCIAL_IMAGE_PREFIX ?? 'social/',
  });
}

export const handler = withTableProbe(
  createSocialHandler(() =>
    createSocialDependencies(process.env, { imageHost: socialImageHostFrom(process.env) }),
  ),
  process.env,
  () => new DynamoDBClient({}),
);

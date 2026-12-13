import { parseArgs } from 'node:util';
import { editorialApiTransport } from '../src/admin/cli-transport.ts';
import { runEditorialCli } from '../src/editorial/cli.ts';
import { REGION, SSM_PREFIX, TABLE_NAME } from '../infra/delivery.ts';
import { createXPostDependencies } from '../src/jobs/x-post-dependencies.ts';
import { getEditorialDate, isIsoDate } from '../src/shared/dates.ts';
import { isPublishedDate } from '../src/tracks/publication.ts';
import { previewXEdition, publishXEdition } from '../src/x-posts/publish.ts';
import { reconcileXEdition } from '../src/x-posts/reconcile.ts';
import { XRequestError } from '../src/x-posts/x-client.ts';

const editorialCommands = { text: 'x-text', next: 'x-next', note: 'x-note' } as const;
const [first, ...args] = process.argv.slice(2);

async function runLegacy() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { date: { type: 'string' }, write: { type: 'boolean', default: false } },
  });
  const [command] = positionals;
  if (
    positionals.length !== 1 ||
    !command ||
    !['status', 'verify-identity', 'reconcile', 'publish', 'delete'].includes(command)
  ) {
    throw new Error(
      'Usage: node scripts/x-posts.ts <text|next|note|status|verify-identity|reconcile|publish|delete> [--date=YYYY-MM-DD] [--write]',
    );
  }
  if (!process.env.AWS_PROFILE) throw new Error('Set AWS_PROFILE to an authorized profile');
  if (command === 'delete' && !values.write) throw new Error('delete requires --write');
  if (values.write && command !== 'publish' && command !== 'delete') {
    throw new Error('--write only applies to publish or delete');
  }

  const deps = createXPostDependencies({
    TRACKS_TABLE_NAME: TABLE_NAME,
    SSM_PARAMETER_PREFIX: SSM_PREFIX,
    AWS_REGION: REGION,
  });
  if (command === 'verify-identity') {
    return { username: 'daywave365', id: await deps.client.verifyIdentity() };
  }

  const date = values.date;
  if (!date || !isIsoDate(date) || !isPublishedDate(date, getEditorialDate(deps.now()))) {
    throw new Error('--date must identify a published date in YYYY-MM-DD format');
  }

  if (command === 'reconcile') return reconcileXEdition(deps, date);
  if (command === 'publish') {
    return values.write
      ? publishXEdition(deps, date)
      : { date, dryRun: true, ...(await previewXEdition(deps, date)) };
  }

  const current = await deps.store.read(date);
  if (command === 'status') return current ? { date, ...current } : { date, status: 'NOT_FOUND' };
  if (current?.status === 'DELETED') return { date, ...current };
  if (current?.status !== 'POSTED' || !current.postId)
    throw new Error('No recorded post to delete');
  await deps.client.delete(current.postId);
  const next = {
    status: 'DELETED' as const,
    postId: current.postId,
    updatedAt: deps.now().toISOString(),
  };
  if (!(await deps.store.finish(date, current, next))) {
    throw new Error('Post deleted in X but its stored state changed');
  }
  return { date, ...next };
}

try {
  if (first && Object.hasOwn(editorialCommands, first)) {
    const command = editorialCommands[first as keyof typeof editorialCommands];
    process.exitCode = await runEditorialCli([command, ...args], {
      env: process.env,
      log: console.log,
      remote: editorialApiTransport(process.env, REGION),
    });
  } else {
    console.log(JSON.stringify(await runLegacy(), null, 2));
  }
} catch (error) {
  const message =
    error instanceof XRequestError
      ? error.message
      : error instanceof Error && error.constructor === Error
        ? error.message
        : 'X posts operation failed';
  console.error(message);
  process.exitCode = 1;
}

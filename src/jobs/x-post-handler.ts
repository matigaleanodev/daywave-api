import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { withTableProbe } from '../diagnostics/table-probe.ts';
import { getEditorialDate } from '../shared/dates.ts';
import { publishXEdition, type XPublishDependencies } from '../x-posts/publish.ts';
import { createXPostDependencies } from './x-post-dependencies.ts';

export function createXPostHandler(dependencies: () => XPublishDependencies) {
  return async (event?: { scheduledTime?: string }) => {
    const deps = dependencies();
    const scheduled = event?.scheduledTime ? new Date(event.scheduledTime) : deps.now();
    if (!Number.isFinite(scheduled.getTime())) throw new Error('Invalid X job scheduled time');
    const date = getEditorialDate(scheduled);
    try {
      const result = await publishXEdition(deps, date);
      const log =
        result.status === 'BLOCKED' || result.status === 'UNKNOWN' ? console.error : console.log;
      log(JSON.stringify({ event: 'x-post', ...result }));
      return result;
    } catch {
      console.error(JSON.stringify({ event: 'x-post', date, status: 'FAILED' }));
      throw new Error('X post job failed');
    }
  };
}

export const handler = withTableProbe(
  createXPostHandler(() => createXPostDependencies(process.env)),
  process.env,
  () => new DynamoDBClient({}),
);

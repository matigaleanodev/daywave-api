import {
  GetCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import {
  distPartition,
  distSortKey,
  OUTCOME_FIELDS,
  type DistributionRecord,
  type DistributionRef,
  type DistributionScope,
  type DistributionStore,
} from './store.ts';
import { isSocialChannel } from './types.ts';

/** Registro `DIST` en la tabla editorial. Solo usa `UpdateItem` condicional, `GetItem` y `Query`. */
export function createDynamoDistributionStore(
  client: DynamoDBDocumentClient,
  tableName: string,
): DistributionStore {
  const key = (ref: DistributionRef) => ({
    pk: distPartition(ref.scope),
    date: distSortKey(ref.key, ref.channel),
  });

  async function conditionalUpdate(input: UpdateCommand['input']): Promise<boolean> {
    try {
      await client.send(new UpdateCommand(input));
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  }

  const toRecord = (item: Record<string, unknown>): DistributionRecord => {
    const record = {
      status: item.status,
      attemptId: item.attemptId,
      updatedAt: item.updatedAt,
      attempts: item.attempts,
      createdAt: item.createdAt,
    } as DistributionRecord;
    for (const field of OUTCOME_FIELDS) {
      if (item[field] !== undefined) Object.assign(record, { [field]: item[field] });
    }
    return record;
  };

  return {
    async read(ref) {
      const { Item } = await client.send(
        new GetCommand({ TableName: tableName, Key: key(ref), ConsistentRead: true }),
      );
      return Item ? toRecord(Item) : undefined;
    },

    reserve(ref, attemptId, at, corrected) {
      return conditionalUpdate({
        TableName: tableName,
        Key: key(ref),
        ConditionExpression: corrected
          ? '#status = :blocked AND attemptId = :previousAttempt AND updatedAt = :previousAt'
          : 'attribute_not_exists(pk) OR (#status = :retryable AND (attribute_not_exists(retryAt) OR retryAt <= :now))',
        UpdateExpression:
          'SET #status = :posting, attemptId = :attemptId, updatedAt = :at, createdAt = if_not_exists(createdAt, :at), editionKey = :editionKey, channel = :channel REMOVE postId, #permalink, reason, httpStatus, diagnostic, retryAt ADD attempts :one',
        ExpressionAttributeNames: { '#status': 'status', '#permalink': 'permalink' },
        ExpressionAttributeValues: {
          ...(corrected
            ? {
                ':blocked': 'BLOCKED',
                ':previousAttempt': corrected.attemptId,
                ':previousAt': corrected.updatedAt,
              }
            : { ':retryable': 'RETRYABLE', ':now': Math.floor(Date.parse(at) / 1000) }),
          ':posting': 'POSTING',
          ':attemptId': attemptId,
          ':at': at,
          ':editionKey': ref.key,
          ':channel': ref.channel,
          ':one': 1,
        },
      });
    },

    finish(ref, expected, next) {
      const set = ['#status = :nextStatus', 'updatedAt = :at'];
      const remove: string[] = [];
      const names: Record<string, string> = { '#status': 'status' };
      const values: Record<string, unknown> = {
        ':expectedStatus': expected.status,
        ':attemptId': expected.attemptId,
        ':expectedAt': expected.updatedAt,
        ':nextStatus': next.status,
        ':at': next.updatedAt,
      };
      for (const field of OUTCOME_FIELDS) {
        names[`#${field}`] = field;
        if (next[field] === undefined) {
          remove.push(`#${field}`);
        } else {
          set.push(`#${field} = :${field}`);
          values[`:${field}`] = next[field];
        }
      }
      return conditionalUpdate({
        TableName: tableName,
        Key: key(ref),
        ConditionExpression:
          '#status = :expectedStatus AND attemptId = :attemptId AND updatedAt = :expectedAt',
        UpdateExpression: `SET ${set.join(', ')}${remove.length ? ` REMOVE ${remove.join(', ')}` : ''}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      });
    },

    async list(scope: DistributionScope) {
      const records: (DistributionRecord & { ref: DistributionRef })[] = [];
      let startKey: Record<string, unknown> | undefined;
      do {
        const page = await client.send(
          new QueryCommand({
            TableName: tableName,
            KeyConditionExpression: 'pk = :pk',
            ExpressionAttributeValues: { ':pk': distPartition(scope) },
            ConsistentRead: true,
            ...(startKey && { ExclusiveStartKey: startKey }),
          }),
        );
        for (const item of page.Items ?? []) {
          const channel = String(item.channel);
          if (!isSocialChannel(channel)) continue;
          records.push({
            ...toRecord(item),
            ref: { scope, key: String(item.editionKey), channel },
          });
        }
        startKey = page.LastEvaluatedKey;
      } while (startKey);
      return records;
    },
  };
}

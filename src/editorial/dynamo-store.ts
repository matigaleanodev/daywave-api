import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import {
  EditorialConflictError,
  MAX_TRANSACTION_ITEMS,
  type EditorialStore,
  type Expectation,
  type Item,
  type Write,
} from './store.ts';

const CONFLICTS = new Set(['ConditionalCheckFailed', 'TransactionConflict']);

const condition = (expect: Expectation) =>
  expect === 'absent'
    ? { ConditionExpression: 'attribute_not_exists(pk)' }
    : {
        ConditionExpression: '#version = :version',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':version': expect },
      };

/** Misma tabla que las canciones y el catálogo (`pk` + `date`). */
export class DynamoEditorialStore implements EditorialStore {
  readonly #client: DynamoDBDocumentClient;
  readonly #tableName: string;

  constructor(client: DynamoDBDocumentClient, tableName: string) {
    this.#client = client;
    this.#tableName = tableName;
  }

  async get(pk: string, date: string) {
    const { Item } = await this.#client.send(
      new GetCommand({ TableName: this.#tableName, Key: { pk, date }, ConsistentRead: true }),
    );
    return (Item as Item | undefined) ?? null;
  }

  async list(pk: string, range?: { from: string; to: string }) {
    const items: Item[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const { Items = [], LastEvaluatedKey } = await this.#client.send(
        new QueryCommand({
          TableName: this.#tableName,
          KeyConditionExpression: range ? 'pk = :pk AND #date BETWEEN :from AND :to' : 'pk = :pk',
          ...(range && { ExpressionAttributeNames: { '#date': 'date' } }),
          ExpressionAttributeValues: {
            ':pk': pk,
            ...(range && { ':from': range.from, ':to': range.to }),
          },
          ConsistentRead: true,
          ...(startKey && { ExclusiveStartKey: startKey }),
        }),
      );
      items.push(...(Items as Item[]));
      startKey = LastEvaluatedKey;
    } while (startKey);
    return items;
  }

  async transact(writes: Write[]) {
    if (writes.length === 0) return;
    if (writes.length > MAX_TRANSACTION_ITEMS) {
      // No es un conflicto: reintentar no lo resuelve.
      throw new Error(`La operación toca ${writes.length} ítems y supera una transacción`);
    }
    const TableName = this.#tableName;
    const items = writes.map((write) => {
      if (write.type === 'delete') return { Delete: { TableName, Key: { ...write.key } } };
      if (write.type === 'check') {
        return { ConditionCheck: { TableName, Key: { ...write.key }, ...condition(write.expect) } };
      }
      return {
        Put: {
          TableName,
          Item: write.item,
          ...(write.expect !== undefined && condition(write.expect)),
        },
      };
    }) as NonNullable<TransactWriteCommandInput['TransactItems']>;
    try {
      await this.#client.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (error) {
      if (!(error instanceof TransactionCanceledException)) throw error;
      const codes = (error.CancellationReasons ?? [])
        .map((reason) => reason.Code ?? 'None')
        .filter((code) => code !== 'None');
      // Un error permanente (validación, capacidad) no es un conflicto: se propaga.
      if (codes.some((code) => !CONFLICTS.has(code))) throw error;
      throw new EditorialConflictError(codes.join(', '));
    }
  }
}

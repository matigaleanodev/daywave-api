import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { CatalogConflictError, type CatalogCommit, type CatalogRepository } from './repository.ts';
import type { Artist, Work } from './types.ts';

/** Misma tabla que las canciones (`pk` + `date`, que aquí guarda el identificador). */
export const WORK_PARTITION = 'WORK';
export const ARTIST_PARTITION = 'CATART';
export const XREF_PARTITION = 'XREF';
/** Guardián que escribe el modelo editorial al referenciar una obra. */
export const WORKREF_PARTITION = 'WORKREF';
const MAX_TRANSACTION_ITEMS = 100;

export class DynamoCatalogRepository implements CatalogRepository {
  readonly #client: DynamoDBDocumentClient;
  readonly #tableName: string;

  constructor(client: DynamoDBDocumentClient, tableName: string) {
    this.#client = client;
    this.#tableName = tableName;
  }

  async #get(pk: string, key: string): Promise<Record<string, unknown> | null> {
    const { Item } = await this.#client.send(
      new GetCommand({
        TableName: this.#tableName,
        Key: { pk, date: key },
        ConsistentRead: true,
      }),
    );
    return Item ?? null;
  }

  async getWork(id: string) {
    const item = await this.#get(WORK_PARTITION, id);
    return item ? (item.data as Work) : null;
  }

  async getArtist(id: string) {
    const item = await this.#get(ARTIST_PARTITION, id);
    return item ? (item.data as Artist) : null;
  }

  async getXref(key: string) {
    const item = await this.#get(XREF_PARTITION, key);
    return item ? (item.target as string) : null;
  }

  async isReferenced(workId: string) {
    return (await this.#get(WORKREF_PARTITION, workId)) !== null;
  }

  async listWorks() {
    const works: Work[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const { Items = [], LastEvaluatedKey } = await this.#client.send(
        new QueryCommand({
          TableName: this.#tableName,
          KeyConditionExpression: 'pk = :pk',
          ExpressionAttributeValues: { ':pk': WORK_PARTITION },
          ConsistentRead: true,
          ...(startKey && { ExclusiveStartKey: startKey }),
        }),
      );
      works.push(...Items.map((item) => item.data as Work));
      startKey = LastEvaluatedKey;
    } while (startKey);
    return works;
  }

  async commit({ works = [], artists = [], xrefs = [], retiring = [], copy }: CatalogCommit) {
    const versioned = (pk: string, item: Work | Artist) => ({
      Put: {
        TableName: this.#tableName,
        Item: { pk, date: item.id, version: item.version, data: item },
        ...(copy || item.version === 1
          ? { ConditionExpression: 'attribute_not_exists(pk)' }
          : {
              ConditionExpression: '#version = :previous',
              ExpressionAttributeNames: { '#version': 'version' },
              ExpressionAttributeValues: { ':previous': item.version - 1 },
            }),
      },
    });
    const items = [
      ...works.map((work) => versioned(WORK_PARTITION, work)),
      ...artists.map((artist) => versioned(ARTIST_PARTITION, artist)),
      ...xrefs.map(({ key, target, expected }) => ({
        Put: {
          TableName: this.#tableName,
          Item: { pk: XREF_PARTITION, date: key, target },
          ...(copy || expected === undefined
            ? { ConditionExpression: 'attribute_not_exists(pk)' }
            : {
                ConditionExpression: '#target = :expected',
                ExpressionAttributeNames: { '#target': 'target' },
                ExpressionAttributeValues: { ':expected': expected },
              }),
        },
      })),
      ...retiring.map((id) => ({
        ConditionCheck: {
          TableName: this.#tableName,
          Key: { pk: WORKREF_PARTITION, date: id },
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      })),
    ];
    if (items.length === 0) return;
    if (items.length > MAX_TRANSACTION_ITEMS) {
      throw new CatalogConflictError(`${items.length} items exceed one transaction`);
    }
    try {
      await this.#client.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (error) {
      if (error instanceof TransactionCanceledException) {
        const codes = (error.CancellationReasons ?? []).map((reason) => reason.Code ?? 'None');
        throw new CatalogConflictError(codes.filter((code) => code !== 'None').join(', '));
      }
      throw error;
    }
  }
}

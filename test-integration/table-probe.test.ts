import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it } from 'vitest';
import {
  PROBE_OPERATIONS,
  PROBE_PARTITIONS,
  PROBE_SORT_KEY,
  runTableProbe,
} from '../src/diagnostics/table-probe.ts';
import { integrationEnvironment } from './support/aws.ts';
import { DUMMY_ACCESS_KEY_ID, DUMMY_REGION, DUMMY_SECRET_ACCESS_KEY } from './support/guard.ts';
import { useTables } from './support/fixtures.ts';

const newTable = useTables();

describe('sonda de escritura sobre DynamoDB Local', () => {
  it('las condiciones imposibles se evalúan en todas las operaciones y no cambian nada', async () => {
    const { client, tableName } = await newTable();
    // Peor caso: ya existen ítems con la clave reservada de la sonda (no debe tocarlos).
    for (const partition of ['ENTRY', 'CONFIG', 'TRACK']) {
      await client.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            pk: partition,
            date: PROBE_SORT_KEY,
            daywave: 'original',
            'daywave-never': 'x',
          },
        }),
      );
    }
    await client.send(
      new PutCommand({ TableName: tableName, Item: { pk: 'CONFIG', date: 'otro', valor: 1 } }),
    );
    const snapshot = async () =>
      JSON.stringify(
        (
          (await client.send(new ScanCommand({ TableName: tableName, ConsistentRead: true })))
            .Items ?? []
        ).sort((a, b) => `${a.pk}${a.date}`.localeCompare(`${b.pk}${b.date}`)),
      );
    const before = await snapshot();

    const low = new DynamoDBClient({
      endpoint: integrationEnvironment().endpoint,
      region: DUMMY_REGION,
      credentials: { accessKeyId: DUMMY_ACCESS_KEY_ID, secretAccessKey: DUMMY_SECRET_ACCESS_KEY },
    });
    const report = await runTableProbe(low, { table: tableName, identity: 'dynamodb-local' });

    // DynamoDB Local no aplica IAM: todo llega a evaluar la condición y ninguna escribe.
    const failed = report.results.filter(({ verdict }) => verdict !== 'authorized');
    expect(failed).toEqual([]);
    expect(report.results).toHaveLength(PROBE_PARTITIONS.length * PROBE_OPERATIONS.length);
    expect(await snapshot()).toBe(before);
  });
});

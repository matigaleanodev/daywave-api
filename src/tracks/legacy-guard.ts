/**
 * Las escrituras anteriores al modelo editorial (carga manual, reposición, mantenimiento) no
 * conocen reclamos, vetos ni aprobaciones: dejan de admitirse cuando existe la primera asignación.
 */
import { randomInt } from 'node:crypto';
import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

export const EDITORIAL_MARKER = { pk: 'CONFIG', date: 'editorial-model' };

/**
 * Cambia con cada alta antigua. La primera asignación lo lee antes de listar las ediciones cargadas:
 * si un alta se cuela en el medio, su transacción choca y vuelve a mirar.
 */
export const LEGACY_WRITES = { pk: 'CONFIG', date: 'legacy-writes' };

export class LegacyWriteBlockedError extends Error {
  constructor() {
    super(
      'La tabla ya usa el modelo editorial: esta escritura antigua está deshabilitada. Usar scripts/editorial.ts',
    );
    this.name = 'LegacyWriteBlockedError';
  }
}

/** Elemento de transacción: hace fallar la escritura si el modelo editorial ya está activo. */
export const legacyWriteCheck = (tableName: string) => ({
  ConditionCheck: {
    TableName: tableName,
    Key: { ...EDITORIAL_MARKER },
    ConditionExpression: 'attribute_not_exists(pk)',
  },
});

export const legacyWriteStamp = (tableName: string) => ({
  Put: { TableName: tableName, Item: { ...LEGACY_WRITES, version: randomInt(1, 2 ** 47) } },
});

export async function assertLegacyWritesAllowed(
  client: DynamoDBDocumentClient,
  tableName: string,
): Promise<void> {
  const { Item } = await client.send(
    new GetCommand({ TableName: tableName, Key: EDITORIAL_MARKER, ConsistentRead: true }),
  );
  if (Item) throw new LegacyWriteBlockedError();
}

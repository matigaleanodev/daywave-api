import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoEditorialStore } from '../editorial/dynamo-store.ts';
import { createExtraReader } from '../editorial/extra-reader.ts';
import { extraSourceFrom, type ExtraSource } from './extras.ts';

/**
 * Extraordinarias de la tabla desplegada (solo lectura de la partición `EXTRA`). Sin tabla
 * (local, fixtures) no hay ninguna: `/api/extras` responde vacío, como un repositorio vacío.
 */
export function createExtraSource(env: NodeJS.ProcessEnv): ExtraSource | undefined {
  if (!env.TRACKS_TABLE_NAME) return undefined;
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return extraSourceFrom(
    createExtraReader(new DynamoEditorialStore(client, env.TRACKS_TABLE_NAME)),
  );
}

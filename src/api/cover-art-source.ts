import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoCatalogRepository } from '../catalog/dynamo-repository.ts';
import { createCoverArtSource, type CoverArtSource } from './cover-art.ts';

/** Fuente de tapas de la tabla desplegada. Sin tabla (local, fixtures) no hay ninguna. */
export function createCoverArtSourceFromEnv(env: NodeJS.ProcessEnv): CoverArtSource | undefined {
  const tableName = env.TRACKS_TABLE_NAME;
  if (!tableName) return undefined;
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return createCoverArtSource({ catalog: new DynamoCatalogRepository(client, tableName) });
}

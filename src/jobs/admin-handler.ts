import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createAdminHandler, type AdminAppOptions } from '../admin/app.ts';
import { DynamoCatalogRepository } from '../catalog/dynamo-repository.ts';
import { createAlertService } from '../editorial/alerts.ts';
import { createBankService } from '../editorial/bank.ts';
import { DynamoEditorialStore } from '../editorial/dynamo-store.ts';
import { createEditorialService } from '../editorial/service.ts';
import { createProtectionReader } from '../editorial/weekly-close.ts';
import { EDITORIAL_MARKER } from '../tracks/legacy-guard.ts';

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Environment variable ${name} is required`);
  return value;
}

/**
 * Dependencias de la API protegida: los mismos casos de uso que la CLI editorial, sobre la tabla
 * de producción. Sin credenciales de terceros: esta Lambda no llama a Spotify, OpenAI ni X.
 */
export function createAdminDependencies(env: NodeJS.ProcessEnv): AdminAppOptions {
  const tableName = requiredEnv(env, 'TRACKS_TABLE_NAME');
  const accountId = requiredEnv(env, 'ADMIN_ALLOWED_ACCOUNT');
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const store = new DynamoEditorialStore(client, tableName);
  const catalog = new DynamoCatalogRepository(client, tableName);
  return {
    accountId,
    modelActive: async () => (await store.get(EDITORIAL_MARKER.pk, EDITORIAL_MARKER.date)) !== null,
    service: createEditorialService({ store, catalog }),
    catalog,
    alerts: createAlertService({ store }),
    protection: createProtectionReader({ store }),
    bank: createBankService({ store, catalog }),
  };
}

export const handler = createAdminHandler(createAdminDependencies(process.env));

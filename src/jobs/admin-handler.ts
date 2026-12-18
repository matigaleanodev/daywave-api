import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { withTableProbe } from '../diagnostics/table-probe.ts';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createAdminHandler, type AdminAppOptions } from '../admin/app.ts';
import { createBoundedResolver } from '../catalog/bounded-resolver.ts';
import { DynamoCatalogRepository } from '../catalog/dynamo-repository.ts';
import { createAlertService } from '../editorial/alerts.ts';
import { createBankService } from '../editorial/bank.ts';
import { DynamoEditorialStore } from '../editorial/dynamo-store.ts';
import { createExtraReader } from '../editorial/extra-reader.ts';
import { createEditorialService } from '../editorial/service.ts';
import { createProtectionReader } from '../editorial/weekly-close.ts';
import { createAdminEphemerides } from '../admin/ephemeris-admin.ts';
import { recheckEphemeris } from '../ephemeris/collect/recheck.ts';
import { createCollectorSources } from '../ephemeris/collect/sources.ts';
import { EDITORIAL_MARKER } from '../tracks/legacy-guard.ts';

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Environment variable ${name} is required`);
  return value;
}

/**
 * Dependencias de la API protegida: los mismos casos de uso que la CLI editorial, sobre la tabla
 * de producción. Sin credenciales de terceros: no llama a Spotify, OpenAI ni X. Solo consulta las
 * fuentes públicas del catálogo (MusicBrainz, ListenBrainz y Wikidata) cuando Mati lo pide.
 */
export function createAdminDependencies(env: NodeJS.ProcessEnv): AdminAppOptions {
  const tableName = requiredEnv(env, 'TRACKS_TABLE_NAME');
  const accountId = requiredEnv(env, 'ADMIN_ALLOWED_ACCOUNT');
  const contact = requiredEnv(env, 'DAYWAVE_CONTACT');
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const store = new DynamoEditorialStore(client, tableName);
  const catalog = new DynamoCatalogRepository(client, tableName);
  const service = createEditorialService({ store, catalog });
  const reader = createExtraReader(store);
  return {
    accountId,
    modelActive: async () => (await store.get(EDITORIAL_MARKER.pk, EDITORIAL_MARKER.date)) !== null,
    service,
    extras: {
      request: (input, command) => service.requestExtra(input, command),
      list: (range) => reader.listExtras(range),
      get: (date, id) => reader.getExtra(date, id),
    },
    ephemerides: createAdminEphemerides({
      store,
      catalog,
      service,
      // Reverificación acotada de una efeméride: mismos clientes y plazo corto que en el tick.
      recheck: (eph, { deadline }) =>
        recheckEphemeris(eph, { catalog, sources: createCollectorSources(contact, deadline) }),
    }),
    catalog,
    alerts: createAlertService({ store }),
    protection: createProtectionReader({ store }),
    bank: createBankService({ store, catalog }),
    resolve: createBoundedResolver(contact),
  };
}

export const handler = withTableProbe(
  createAdminHandler(createAdminDependencies(process.env)),
  process.env,
  () => new DynamoDBClient({}),
);

// Operaciones editoriales (propuestas, aprobaciones, fechas, vetos, enlaces, historial). Uso:
//   node scripts/editorial.ts help
//   node scripts/editorial.ts entries --local
//   AWS_PROFILE=<perfil> node scripts/editorial.ts calendar --from=2027-01-01 --to=2027-01-31
// Sin --write todo es dry-run. No llama a Spotify ni a ningún proveedor musical.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { REGION, TABLE_NAME } from '../infra/delivery.ts';
import { editorialApiTransport } from '../src/admin/cli-transport.ts';
import { localDynamoTable } from '../src/catalog/cli.ts';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import { runEditorialCli } from '../src/editorial/cli.ts';
import { runTableProbe } from '../src/diagnostics/table-probe.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';

process.exit(
  await runEditorialCli(process.argv.slice(2), {
    env: process.env,
    log: (line) => console.log(line),
    remote: editorialApiTransport(process.env, REGION),
    probeTable: () =>
      runTableProbe(new DynamoDBClient({ region: REGION }), {
        table: TABLE_NAME,
        identity: process.env.AWS_PROFILE ?? 'github-oidc',
      }),
    backend: async (endpoint) => {
      const { client, tableName } = endpoint
        ? await localDynamoTable(endpoint)
        : {
            client: DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION })),
            tableName: TABLE_NAME,
          };
      console.error(endpoint ? `target: ${tableName} (local)` : `target: ${tableName} (${REGION})`);
      return {
        store: new DynamoEditorialStore(client, tableName),
        catalog: new DynamoCatalogRepository(client, tableName),
      };
    },
  }),
);

// Curador editorial en modo sombra. Uso:
//   node scripts/curator.ts help
//   node scripts/curator.ts shadow --from=2027-02-01 --to=2027-02-07 --local --model-file=respuestas.json
//   node scripts/curator.ts guide publish --file=guia.md --reason=M --local --write
// Sin --write todo es dry-run. Solo escribe en SHADOW# (y GUIDE al publicar la guía, por Mati).
// No llama a Spotify; esta etapa no trae un adaptador real del modelo.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { REGION, TABLE_NAME } from '../infra/delivery.ts';
import { localDynamoTable } from '../src/catalog/cli.ts';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import { runCuratorCli } from '../src/curator/cli.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';

process.exit(
  await runCuratorCli(process.argv.slice(2), {
    env: process.env,
    log: (line) => console.log(line),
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

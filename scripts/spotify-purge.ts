// Limpieza de datos de Spotify guardados con la política anterior (cero persistencia). Uso:
//   node scripts/spotify-purge.ts --profile=<perfil>                       (ensayo: no escribe)
//   node scripts/spotify-purge.ts --profile=<perfil> --write --confirm=tracks365-tracks
//   node scripts/spotify-purge.ts --profile=<perfil> --verify              (código 1 si queda algo)
//   node scripts/spotify-purge.ts --check-file=<archivo.json>              (archivos locales)
// Con --identifications=<archivo.json> (identificaciones aprobadas por Mati, ver
// src/privacy/identifications.ts) los LINK legados listados quedan con esa identificación y sus
// tolerancias, y el resto `verified`; el ensayo informa qué identificación quedaría por grabación.
// Correr después de desplegar el código que ya no guarda datos de Spotify. Nunca imprime valores:
// solo particiones, claves saneadas y rutas. Las escrituras de ítems exigen un rol de
// TABLE_WRITER_ROLES (infra/delivery.ts): con un perfil SSO solo funcionan el ensayo y --verify.
// En producción corre desde GitHub Actions (`editorial-load`, acciones spotify-purge-*) con el rol
// `tracks365-spotify-purge` y sus credenciales OIDC, sin perfil.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { REGION, TABLE_NAME } from '../infra/delivery.ts';
import { runSpotifyPurgeCli } from '../src/privacy/cli.ts';

process.exit(
  await runSpotifyPurgeCli(process.argv.slice(2), {
    defaults: { table: TABLE_NAME, region: REGION },
    env: process.env,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    createClient: ({ region, profile }) =>
      DynamoDBDocumentClient.from(new DynamoDBClient({ region, ...(profile && { profile }) })),
  }),
);

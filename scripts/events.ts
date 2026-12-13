// Efemérides y reservas de fecha (sesión 08) por la API protegida. Uso:
//   node scripts/events.ts help
//   AWS_PROFILE=<perfil> ADMIN_API_URL=<url> node scripts/events.ts list --from=2027-03-01 --to=2027-03-31
// Sin --write todo es ensayo. No llama a Spotify; la recopilación corre en el tick editorial.
import { REGION } from '../infra/delivery.ts';
import { editorialApiTransport } from '../src/admin/cli-transport.ts';
import { runEventsCli } from '../src/admin/events-cli.ts';

process.exit(
  await runEventsCli(process.argv.slice(2), {
    env: process.env,
    log: (line) => console.log(line),
    remote: editorialApiTransport(process.env, REGION),
  }),
);

// Sincronización manual de la playlist anual. Uso:
//   AWS_PROFILE=<perfil> node scripts/playlist.ts sync            (dry-run)
//   AWS_PROFILE=<perfil> node scripts/playlist.ts sync --write    (crea/agrega en Spotify y registra)
// Lee la tabla (DynamoDB) y las credenciales (Parameter Store) reales. Las ediciones se resuelven
// en Spotify al ejecutar (cero persistencia): ninguna salida imprime IDs ni URL de pistas, solo
// claves de edición (fecha o fecha#id) y veredictos propios. Los únicos IDs y URL impresos son los
// de las playlists propias de Daywave y la cuenta autorizada. El dry-run (por defecto) con registro
// guardado de la playlist del año resuelve lo pendiente, lee la playlist real y reporta lo que agregaría;
// sin registro no consulta Spotify y el resultado es una cota superior (al escribir se reutiliza
// una playlist existente con el mismo nombre en vez de duplicarla). No modifica playlists ni
// registros de sincronización ni toma el candado; su única escritura posible es guardar en
// Parameter Store un refresh token que Spotify haya rotado (requiere ssm:PutParameter), porque
// descartarlo podría invalidar la autorización. Escribir playlists y registros exige --write.
// Solo se consideran días terminados en todas las zonas (desde las 12:00 UTC de D+1).
//   AWS_PROFILE=<perfil> node scripts/playlist.ts info                 (cuenta y playlists registradas)
//   AWS_PROFILE=<perfil> node scripts/playlist.ts rehearse [--write] [--playlist-id=<ensayo>] \
//     [--sample=muestra.json] [--now=2027-01-03T12:30:00Z]
// `rehearse` ensaya la sincronización real contra una playlist de prueba de la cuenta autorizada,
// con canciones de muestra en memoria (fecha, título, intérprete y álbum opcional) que se resuelven
// en el momento: solo lee el catálogo para rechazar muestras con canciones todavía no publicables
// (por título e intérprete propios), no escribe la tabla, y rechaza una playlist anual registrada o
// de otro titular. Sin --playlist-id usa la playlist `Daywave - Test` de la cuenta (con --write la
// crea pública si falta). Sin --sample usa una muestra integrada de tres canciones conocidas con
// fechas 2027-01-01..03; el reloj por defecto deja entrar solo las dos primeras. --sample es un
// JSON con [{ "date", "title", "artist", "album"? }]. Con --write corre dos veces (la segunda no
// debe agregar nada).
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { REGION, SSM_PREFIX, TABLE_NAME } from '../infra/delivery.ts';
import { PARAMETER_KEYS, readParameters, SsmParameterStore } from '../src/config/parameters.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';
import { createExtraReader } from '../src/editorial/extra-reader.ts';
import { createPlaylistDependencies } from '../src/jobs/playlist-dependencies.ts';
import { createSpotifyPlaybackResolver } from '../src/links/spotify-link-provider.ts';
import {
  isEligibleForPlaylist,
  isExtraEligibleForPlaylist,
  playlistName,
} from '../src/playlist/eligibility.ts';
import {
  builtInSample,
  DEFAULT_REHEARSAL_NOW,
  RehearsalRefusedError,
  rehearsePlaylistSync,
  resolveTestPlaylist,
  TEST_PLAYLIST_NAME,
  type RehearsalSample,
} from '../src/playlist/rehearsal.ts';
import { syncPlaylists, type SyncReport } from '../src/playlist/sync.ts';
import { isIsoDate } from '../src/shared/dates.ts';
import { HttpError } from '../src/shared/resilient-fetch.ts';
import { createClientCredentialsProvider } from '../src/spotify/auth.ts';
import { SpotifyAuthError } from '../src/spotify/errors.ts';
import { readAllTracks } from '../src/tracks/read-all.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    write: { type: 'boolean', default: false },
    now: { type: 'string' },
    'playlist-id': { type: 'string' },
    sample: { type: 'string' },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const [command] = positionals;
if (command !== 'sync' && command !== 'info' && command !== 'rehearse') {
  fail(
    'Usage: node scripts/playlist.ts <sync [--write] [--now=ISO]|info|rehearse [--write] [--playlist-id=ID] [--sample=FILE] [--now=ISO]>',
  );
}
const profile = process.env.AWS_PROFILE;
if (!profile) {
  fail('Set AWS_PROFILE to an authorized profile: ambient credentials are not used on purpose.');
}
if (command === 'sync' && values.write && values.now) {
  fail('--now only works in dry-run: writing always uses the real clock (eligibility and lock).');
}
const clock = values.now ? new Date(values.now) : undefined;
if (clock && Number.isNaN(clock.getTime())) {
  fail('--now must be an ISO 8601 instant, e.g. 2027-01-02T12:30:00Z');
}

const dependencies = await createPlaylistDependencies({
  ...process.env,
  TRACKS_TABLE_NAME: TABLE_NAME,
  SSM_PARAMETER_PREFIX: SSM_PREFIX,
  AWS_REGION: REGION,
});
function handleAuthError(error: unknown): never {
  if (
    error instanceof HttpError &&
    error.status === 403 &&
    /insufficient client scope/i.test(error.body ?? '')
  ) {
    fail(
      'The Spotify authorization lacks a required scope. Authorize again (it keeps the app credentials): ' +
        'AWS_PROFILE=<profile> AWS_REGION=us-east-1 node scripts/spotify-authorize.ts --from-ssm --github-secret --store',
    );
  }
  if (error instanceof SpotifyAuthError && error.failure === 'rotation_not_persisted') {
    fail(
      'Spotify rotated the refresh token but it could not be saved to Parameter Store; nothing else was written. ' +
        'Check that the profile allows ssm:PutParameter on the refresh-token parameter and run again. ' +
        'If the previous token no longer works (invalid_grant), repeat the initial authorization: ' +
        'bash scripts/setup-github-secrets.sh (or node scripts/spotify-authorize.ts --github-secret --store)',
    );
  }
  throw error;
}

/** Años con playlist anual registrada en la tabla (2027 en adelante, hasta el año próximo). */
async function registeredPlaylists() {
  const lastYear = new Date().getUTCFullYear() + 1;
  const records = [];
  for (let year = 2027; year <= Math.max(lastYear, 2027); year += 1) {
    const record = await dependencies.state.getPlaylist(year);
    if (record) records.push(record);
  }
  return records;
}

if (command === 'info') {
  try {
    console.log(`authorized Spotify account: ${await dependencies.playlists.currentUserId()}`);
    const describe = async (label: string, id: string) => {
      const info = await dependencies.playlists.describe(id);
      const items = await dependencies.playlists.listItems(id);
      console.log(
        `${label} · ${info.id} · "${info.name}" · owner ${info.ownerId} · ${info.isPublic === true ? 'public' : info.isPublic === false ? 'private' : 'unknown'} · ${items.length} items · ${info.url}`,
      );
    };
    const records = await registeredPlaylists();
    if (records.length === 0) console.log('annual playlists: (none registered yet)');
    for (const record of records) await describe(`${record.year} (registered)`, record.playlistId);
    // Playlists de la cuenta con el nombre que buscará la sincronización o el ensayo (solo lee).
    const lastYear = Math.max(new Date().getUTCFullYear() + 1, 2027);
    for (const name of [
      ...Array.from({ length: lastYear - 2026 }, (_, index) => playlistName(2027 + index)),
      TEST_PLAYLIST_NAME,
    ]) {
      const found = await dependencies.playlists.findOwnedByName(name);
      if (found) await describe(`by name "${name}"`, found.id);
      else console.log(`by name "${name}": (not found in the account)`);
    }
  } catch (error) {
    handleAuthError(error);
  }
  process.exit(0);
}

/** Resolvedor del ensayo con las credenciales de la app (client credentials). */
async function rehearsalResolver() {
  const parameters = await readParameters(
    new SsmParameterStore(new SSMClient({ region: REGION })),
    SSM_PREFIX,
    [PARAMETER_KEYS.spotifyClientId, PARAMETER_KEYS.spotifyClientSecret],
  );
  return createSpotifyPlaybackResolver({
    tokens: createClientCredentialsProvider({
      clientId: parameters.require(PARAMETER_KEYS.spotifyClientId),
      clientSecret: parameters.require(PARAMETER_KEYS.spotifyClientSecret),
    }),
  });
}

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

function readSample(file: string): RehearsalSample[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(raw) || raw.length === 0) fail('--sample must be a non-empty JSON array');
  return raw.map((entry: unknown, index) => {
    const { date, title, artist, album } = (entry ?? {}) as Record<string, unknown>;
    if (typeof date !== 'string' || !isIsoDate(date) || !isText(title) || !isText(artist)) {
      fail(`sample #${index + 1}: needs an ISO date, a title and an artist`);
    }
    if (album !== undefined && !isText(album)) fail(`sample #${index + 1}: album must be text`);
    return { date, title, artist, ...(album !== undefined && { album }) };
  });
}

/** Canciones (título e intérprete propios) que todavía no pueden estar en una playlist pública. */
async function reservedSongs(now: Date) {
  const extras = await createExtraReader(
    new DynamoEditorialStore(
      DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION })),
      TABLE_NAME,
    ),
  ).listExtras();
  return [
    ...(await readAllTracks(dependencies.tracks)).filter(
      (track) => !isEligibleForPlaylist(track.date, now),
    ),
    ...extras.filter(
      (extra) => !isExtraEligibleForPlaylist({ ...extra, date: extra.editionDate }, now),
    ),
  ].map(({ title, artist }) => ({ title, artist }));
}

if (command === 'rehearse') {
  const rehearsalClock = clock ?? new Date(DEFAULT_REHEARSAL_NOW);
  let playlistId = values['playlist-id'];
  try {
    if (!playlistId) {
      const resolved = await resolveTestPlaylist(dependencies.playlists, {
        dryRun: !values.write,
      });
      if (!resolved) {
        console.log(
          `"${TEST_PLAYLIST_NAME}" does not exist yet: run with --write to create it (public) and rehearse.`,
        );
        process.exit(0);
      }
      if (resolved.created) console.log(`created public test playlist "${TEST_PLAYLIST_NAME}"`);
      playlistId = resolved.id;
    }
  } catch (error) {
    if (error instanceof RehearsalRefusedError) fail(`refused: ${error.message}`);
    handleAuthError(error);
  }
  const sample = values.sample ? readSample(values.sample) : builtInSample();
  console.log(
    `rehearsal on test playlist ${playlistId} — ${values.write ? 'WRITE' : 'dry run'} · clock ${rehearsalClock.toISOString()}`,
  );
  try {
    const report = await rehearsePlaylistSync({
      playlists: dependencies.playlists,
      resolver: await rehearsalResolver(),
      playlistId,
      protectedPlaylistIds: (await registeredPlaylists()).map((record) => record.playlistId),
      // Con el reloj real: lo que todavía no puede estar en una playlist pública, también las
      // extraordinarias futuras o de fecha todavía no cerrada.
      reserved: await reservedSongs(new Date()),
      sample,
      now: rehearsalClock,
      dryRun: !values.write,
    });
    console.log(JSON.stringify(report, null, 2));
    const duplicated = (report.second?.years ?? []).some((year) => year.added.length > 0);
    if (duplicated) fail('second pass added tracks: duplicates detected');
  } catch (error) {
    if (error instanceof RehearsalRefusedError) fail(`refused: ${error.message}`);
    handleAuthError(error);
  }
  process.exit(0);
}

const dryRun = !values.write;
console.log(
  `target: ${TABLE_NAME} (${REGION}, profile ${profile}) — ${
    dryRun
      ? 'dry run: playlists and sync records are not modified (a rotated Spotify refresh token is still saved to Parameter Store)'
      : 'WRITE'
  }`,
);

let report: SyncReport;
try {
  report = await syncPlaylists({ ...dependencies, now: () => clock ?? new Date() }, { dryRun });
} catch (error) {
  handleAuthError(error);
}
console.log(JSON.stringify(report, null, 2));

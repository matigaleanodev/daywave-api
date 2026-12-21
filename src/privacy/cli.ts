/**
 * CLI de la limpieza de datos de Spotify (`scripts/spotify-purge.ts`). Sin `--write` ni `--verify`
 * es un ensayo que no escribe. Nunca imprime valores: solo particiones, claves saneadas y rutas.
 */
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { parseIdentifications, type IdentificationFile } from './identifications.ts';
import { exitCodeOf, PurgeError, runPurge, type PurgeMode, type PurgeReport } from './purge.ts';
import { findSpotifyData, safePath } from './spotify-data.ts';

export interface PurgeCliDependencies {
  defaults: { table: string; region: string };
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Crea el cliente real (sin `profile`: credenciales OIDC del job); las pruebas inyectan uno falso. */
  createClient: (options: { region: string; profile?: string }) => DynamoDBDocumentClient;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  pageSize?: number;
}

export const PURGE_USAGE = [
  'Usage: node scripts/spotify-purge.ts [--table=NAME] [--region=REGION] [--profile=PROFILE]',
  '         (dry run by default)  |  --write --confirm=<table name>  |  --verify',
  '         [--identifications=FILE]  (approved own identifications for legacy LINK items)',
  '       node scripts/spotify-purge.ts --check-file=PATH [--check-file=PATH ...]',
].join('\n');

class UsageError extends Error {}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      options: {
        table: { type: 'string' },
        region: { type: 'string' },
        profile: { type: 'string' },
        write: { type: 'boolean', default: false },
        verify: { type: 'boolean', default: false },
        confirm: { type: 'string' },
        'check-file': { type: 'string', multiple: true },
        identifications: { type: 'string' },
        help: { type: 'boolean', default: false },
      },
    }).values;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

/** Archivos locales (JSON): informa rutas sin valores. 1 si alguno tiene datos de Spotify. */
async function checkFiles(files: string[], deps: PurgeCliDependencies): Promise<number> {
  let dirty = 0;
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      deps.err(`${file}: unreadable (${(error as { code?: string }).code ?? 'invalid JSON'})`);
      dirty += 1;
      continue;
    }
    const paths = findSpotifyData(parsed);
    if (paths.length === 0) {
      deps.out(`${file}: clean`);
      continue;
    }
    dirty += 1;
    const normalized = [...new Set(paths.map(safePath))];
    deps.out(`${file}: ${paths.length} Spotify fields at ${normalized.join(', ')}`);
  }
  return dirty > 0 ? 1 : 0;
}

export async function runSpotifyPurgeCli(
  argv: string[],
  deps: PurgeCliDependencies,
): Promise<number> {
  let values: ReturnType<typeof parse>;
  try {
    values = parse(argv);
  } catch (error) {
    deps.err(`${(error as Error).message}\n${PURGE_USAGE}`);
    return 1;
  }
  if (values.help) {
    deps.out(PURGE_USAGE);
    return 0;
  }
  const files = values['check-file'] ?? [];
  if (files.length > 0) {
    if (values.write || values.verify || values.identifications) {
      deps.err(
        '--check-file only reads local files: do not combine it with --write, --verify or --identifications',
      );
      return 1;
    }
    return checkFiles(files, deps);
  }
  let identifications: IdentificationFile | undefined;
  if (values.identifications !== undefined) {
    identifications = await readIdentifications(values.identifications, deps);
    if (!identifications) return 1;
  }

  const table = values.table ?? deps.defaults.table;
  const region = values.region ?? deps.defaults.region;
  if (values.write && values.verify) {
    deps.err('--write and --verify are exclusive: write first, then verify in a separate run');
    return 1;
  }
  if (values.write && values.confirm !== table) {
    deps.err(`--write needs --confirm=<table name> matching the target table (${table})`);
    return 1;
  }
  const profile = values.profile ?? deps.env.AWS_PROFILE;
  // En GitHub Actions (workflow editorial-load) las credenciales OIDC llegan por el entorno.
  const oidc = deps.env.GITHUB_ACTIONS === 'true' && !!deps.env.AWS_ACCESS_KEY_ID;
  if (!profile && !oidc) {
    deps.err('Set --profile or AWS_PROFILE: ambient credentials are not used on purpose.');
    return 1;
  }
  const mode: PurgeMode = values.write ? 'write' : values.verify ? 'verify' : 'dry-run';
  deps.err(
    `target: ${table} (${region}, ${profile ? `profile ${profile}` : 'github-oidc'}) — ${mode}`,
  );

  try {
    const client = deps.createClient({ region, ...(profile && { profile }) });
    const report = await runPurge(client, table, {
      mode,
      ...(deps.now && { now: deps.now }),
      ...(deps.sleep && { sleep: deps.sleep }),
      ...(deps.pageSize && { pageSize: deps.pageSize }),
      ...(identifications && { identifications }),
    });
    deps.out(JSON.stringify(report, null, 2));
    summarizeIdentifications(report, deps);
    const code = exitCodeOf(report);
    if (mode === 'dry-run' && report.found > 0) {
      deps.err(`dry run: ${report.found} items would change; nothing was written`);
    }
    if (mode === 'write' && code !== 0) {
      deps.err('Some items were not cleaned (manual review or conflicts): rerun, then --verify');
    }
    if (mode === 'verify') {
      deps.err(code === 0 ? 'verify: no Spotify data found' : 'verify: Spotify data remains');
    }
    return code;
  } catch (error) {
    // Solo el nombre: el mensaje del SDK podría citar atributos del ítem.
    const name =
      error instanceof PurgeError ? error.message : errorName(error) || 'unexpected error';
    deps.err(`failed: ${name}`);
    return 1;
  }
}

/** Lee y valida el archivo de identificaciones; informa los errores sin valores de Spotify. */
async function readIdentifications(
  file: string,
  deps: PurgeCliDependencies,
): Promise<IdentificationFile | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    deps.err(`${file}: unreadable (${(error as { code?: string }).code ?? 'invalid JSON'})`);
    return undefined;
  }
  const result = parseIdentifications(parsed);
  if (!result.ok) {
    for (const error of result.errors) deps.err(`${file}: ${error}`);
    return undefined;
  }
  deps.err(
    `${file}: ${result.value.apply.size} identifications to apply, ${result.value.pending.length} pending decisions (not applied)`,
  );
  return result.value;
}

/** Una línea por grabación listada: qué identificación queda y qué falta hacer. */
function summarizeIdentifications(report: PurgeReport, deps: PurgeCliDependencies) {
  const listed = report.identifications;
  if (!listed) return;
  for (const entry of listed.apply) {
    const tolerate = entry.tolerate?.length ? ` [${entry.tolerate.join(', ')}]` : '';
    const next = entry.command ? ` -> ${entry.command}` : '';
    deps.err(
      `${entry.slot} ${entry.recordingId}: ${entry.identification}${tolerate} · ${entry.status}${next}`,
    );
  }
  for (const entry of listed.pending) {
    deps.err(
      `${entry.slot} ${entry.recordingId}: pending decision (${entry.knownReasons.join(', ') || 'no known reasons'}) · stays as the purge leaves it`,
    );
  }
}

const errorName = (error: unknown) =>
  typeof error === 'object' && error !== null && 'name' in error ? String(error.name) : '';

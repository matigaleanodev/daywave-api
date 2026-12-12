import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { importSongs, parseImportFile, type ImportRow, type LinkFile } from './import.ts';
import { InMemoryCatalogRepository, type CatalogSnapshot } from './in-memory-repository.ts';
import { lock, readJson, writeJson, writeText } from './local-store.ts';
import { renderReport, type ImportRun } from './report.ts';
import type { CatalogRepository } from './repository.ts';
import { createResolver, type Sources } from './resolve.ts';
import { CatalogInputError, createCatalogService, type CorrectableField } from './service.ts';
import { createSourceHttp } from './sources/http.ts';
import { createListenBrainz } from './sources/listenbrainz.ts';
import { createMusicBrainz } from './sources/musicbrainz.ts';
import { createWikidata } from './sources/wikidata.ts';
import type { Sourced } from './types.ts';
import type { LinkProvider } from '../links/link-provider.ts';

export const CATALOG_COMMANDS = ['show', 'add', 'enrich', 'correct', 'import'];

export const CATALOG_USAGE = `Uso: node scripts/catalog.ts
  add --title=T --artist=A [--write]
  show <workId> | show --title=T --artist=A  [--json]
  enrich <workId> [--write]
  correct <workId> --field=title|album|year|genre|work-mbid --value=V --source=S --reason=R [--write]
  correct <workId> --merge-into=<workId> --reason=R [--write]
  import resolve --file=programacion.json [--spotify] [--ignore-editorial-ids] [--write]
  import report [--out=informe.md]
Opciones: --dir=.tmp/catalog  --dynamodb-endpoint=http://127.0.0.1:8000  --no-cache
Sin --write nada se guarda. Variables: DAYWAVE_CONTACT (obligatoria para consultar fuentes),
LISTENBRAINZ_TOKEN; con --spotify, SPOTIFY_CLIENT_ID/SPOTIFY_CLIENT_SECRET o AWS_PROFILE.`;

export interface CliDependencies {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** Para pruebas: fuentes y enlaces sin red. */
  sources?: Sources;
  links?: LinkProvider;
  repository?: CatalogRepository;
}

export async function runCatalogCli(
  argv: string[],
  dependencies: CliDependencies,
): Promise<number> {
  const { values } = parseCatalogArgs(argv);
  if (!values.write) return execute(argv, dependencies);
  // Dos escrituras a la vez sobre el mismo archivo se pisarían sin avisar.
  const release = await lock(values.dir);
  try {
    return await execute(argv, dependencies);
  } finally {
    await release();
  }
}

function parseCatalogArgs(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      title: { type: 'string' },
      artist: { type: 'string' },
      field: { type: 'string' },
      value: { type: 'string' },
      source: { type: 'string' },
      reason: { type: 'string' },
      'merge-into': { type: 'string' },
      file: { type: 'string' },
      out: { type: 'string' },
      dir: { type: 'string', default: '.tmp/catalog' },
      'dynamodb-endpoint': { type: 'string' },
      spotify: { type: 'boolean', default: false },
      'ignore-editorial-ids': { type: 'boolean', default: false },
      'no-cache': { type: 'boolean', default: false },
      write: { type: 'boolean', default: false },
      local: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });
}

async function execute(argv: string[], dependencies: CliDependencies): Promise<number> {
  const { env, log } = dependencies;
  const { values, positionals } = parseCatalogArgs(argv);
  const [command, argument] = positionals;
  const dir = values.dir;
  const storeFile = path.join(dir, 'catalog.json');
  const linkFile = path.join(dir, 'spotify-links.json');
  const runFile = path.join(dir, 'import-run.json');
  const need = (name: 'title' | 'artist' | 'file' | 'reason') => {
    const value = values[name];
    if (!value) throw new CatalogInputError(`Falta --${name}`);
    return value;
  };

  // Sin --write se trabaja sobre una copia en memoria; DynamoDB Local es siempre escritura real.
  let memory: InMemoryCatalogRepository | undefined;
  let repository = dependencies.repository;
  let dynamo: [Awaited<ReturnType<typeof localDynamoTable>>['client'], string] | undefined;
  if (!repository && values['dynamodb-endpoint']) {
    if (!values.write) throw new CatalogInputError('--dynamodb-endpoint exige --write');
    const { client, tableName } = await localDynamoTable(values['dynamodb-endpoint']);
    const { DynamoCatalogRepository } = await import('./dynamo-repository.ts');
    repository = new DynamoCatalogRepository(client, tableName);
    dynamo = [client, tableName];
  }
  if (!repository) {
    // Las referencias editoriales del mismo directorio impiden fusiones que las romperían.
    const editorial = await readJson<{ pk: string; date: string }[]>(
      path.join(dir, 'editorial.json'),
      [],
    );
    memory = new InMemoryCatalogRepository(
      await readJson<CatalogSnapshot>(storeFile, { works: [], artists: [], xrefs: {} }),
      (workId) => Promise.resolve(editorial.some((i) => i.pk === 'WORKREF' && i.date === workId)),
    );
    repository = memory;
  }
  const persist = async () => {
    if (!values.write) return;
    if (memory) await writeJson(storeFile, memory.snapshot());
    await revalidateEditorial();
  };
  // Una corrección puede vencer aprobaciones: lo programado se reproyecta enseguida.
  const revalidateEditorial = async () => {
    const { createEditorialService } = await import('../editorial/service.ts');
    let backend;
    let save = async () => {};
    if (memory) {
      const { localBackend } = await import('../editorial/cli.ts');
      ({ persist: save, ...backend } = await localBackend(dir));
    } else if (dynamo) {
      const { DynamoEditorialStore } = await import('../editorial/dynamo-store.ts');
      backend = { catalog: repository, store: new DynamoEditorialStore(...dynamo) };
    } else return;
    let changed = true;
    try {
      const { data, warnings } = await createEditorialService(backend).revalidate();
      changed = data.length > 0;
      for (const warning of warnings) log(`editorial: ${warning}`);
    } finally {
      // Un fallo parcial no descarta las fechas que sí se retiraron.
      if (changed) await save();
    }
  };
  const service = createCatalogService(repository);

  let http: ReturnType<typeof createSourceHttp> | undefined;
  const resolver = ({ fresh = false } = {}) => {
    if (dependencies.sources) return createResolver(dependencies.sources);
    const contact = env.DAYWAVE_CONTACT?.trim();
    if (!contact) {
      throw new CatalogInputError('Definí DAYWAVE_CONTACT (mail o URL): MusicBrainz lo exige');
    }
    http = createSourceHttp({
      userAgent: `daywave-api/0.2 ( ${contact} )`,
      listenBrainzToken: env.LISTENBRAINZ_TOKEN?.trim(),
      cacheDir: fresh || values['no-cache'] ? undefined : path.join(dir, 'http'),
    });
    return createResolver({
      musicbrainz: createMusicBrainz(http),
      listenbrainz: createListenBrainz(http),
      wikidata: createWikidata(http),
    });
  };
  const saved = () => (values.write ? '' : ' (dry-run: nada guardado, usar --write)');

  if (command === 'add') {
    const { draft, failures } = await resolver()({ title: need('title'), artist: need('artist') });
    const { outcome, work } = await service.save(draft, { failed: failures.map((f) => f.source) });
    await persist();
    log(JSON.stringify({ outcome, work, failures }, null, 2));
    log(`${work.id}: ${outcome}, ${work.cases.length} caso(s) abiertos${saved()}`);
    return 0;
  }

  if (command === 'show') {
    const work = argument
      ? await service.currentWork(argument)
      : await service.findByTitleAndArtist(need('title'), need('artist'));
    if (!work) throw new CatalogInputError('Obra no encontrada');
    const artists = await Promise.all(work.artistIds.map((id) => repository.getArtist(id)));
    if (values.json) log(JSON.stringify({ work, artists }, null, 2));
    else {
      const recording = work.recordings.find((r) => r.id === work.preferredRecordingId)!;
      log(`${work.id} · ${work.title.value} — ${work.credit.value}`);
      log(
        `álbum ${recording.album?.value ?? '—'} (${recording.album?.source ?? '—'}) · año ${recording.year?.value ?? '—'} (${recording.year?.source ?? '—'})`,
      );
      log(`identidad ${work.identity} · confianza ${work.confidence} · ${work.verification}`);
      for (const c of work.cases) {
        log(`${c.category} ${c.field} (${c.kind}): ${c.message} ${c.values?.join(' / ') ?? ''}`);
      }
    }
    return 0;
  }

  if (command === 'enrich') {
    const work = argument ? await service.currentWork(argument) : null;
    if (!work) throw new CatalogInputError('Obra no encontrada');
    const artist = await repository.getArtist(work.artistIds[0]!);
    const recording = work.recordings.find((r) => r.id === work.preferredRecordingId)!;
    const editorial = (data: Sourced<unknown> | undefined) =>
      data?.source === 'editorial' ? data : undefined;
    const album = editorial(recording.album);
    const year = editorial(recording.year);
    const approved = recording.mbid?.source === 'editorial' ? recording.mbid : undefined;
    const { draft, failures } = await resolver({ fresh: true })({
      title: work.title.value,
      artist: artist?.name.value ?? work.credit.value,
      editorial: {
        album: album?.value as string | undefined,
        albumReference: album?.reference,
        year: year?.value as number | undefined,
        yearReference: year?.reference,
        recordingMbid: approved?.value,
        reference: work.title.reference,
      },
      known: { artistMbid: artist?.mbid?.value, recordingMbid: recording.mbid?.value },
    });
    const result = await service.save(draft, { failed: failures.map((f) => f.source) });
    await persist();
    log(JSON.stringify({ outcome: result.outcome, cases: result.work.cases, failures }, null, 2));
    log(`${result.work.id}: ${result.outcome}${saved()}`);
    return 0;
  }

  if (command === 'correct') {
    if (!argument) throw new CatalogInputError('Falta el workId');
    const into = values['merge-into'];
    const work = into
      ? await service.merge(argument, into, need('reason'))
      : await service.correct(argument, {
          field: correctableField(values.field),
          value: values.value ?? '',
          source: values.source ?? '',
          reason: need('reason'),
        });
    await persist();
    log(`${work.id}: ${into ? `recibe ${argument}` : 'corregida'}${saved()}`);
    return 0;
  }

  if (command === 'import' && argument === 'resolve') {
    const file = need('file');
    const items = parseImportFile(JSON.parse(await readFile(file, 'utf8')), {
      useEditorialIds: !values['ignore-editorial-ids'],
      reference: path.basename(file),
    });
    const linkData = await readJson<LinkFile>(linkFile, {});
    const provider = values.spotify ? (dependencies.links ?? (await spotifyLinks(env))) : undefined;
    const run = await readJson<ImportRun>(runFile, { rows: [], runs: [] });
    const startedAt = new Date();
    const resolve = resolver();
    const rows: ImportRow[] = await importSongs(items, {
      resolve,
      service,
      repository,
      links: provider && { provider, file: linkData },
      onRow: async (row) => {
        log(
          `${row.key} · ${row.title}: ${row.outcome}${row.failures.length ? `, ${row.failures.length} error(es)` : ''}`,
        );
        await persist();
        if (values.write && provider) await writeJson(linkFile, linkData);
      },
    });
    const outcomes: Record<string, number> = {};
    for (const row of rows) outcomes[row.outcome] = (outcomes[row.outcome] ?? 0) + 1;
    run.rows = rows;
    run.runs.push({
      startedAt: startedAt.toISOString(),
      durationMs: Date.now() - startedAt.getTime(),
      requests: http?.stats() ?? [],
      outcomes,
    });
    if (values.write) await writeJson(runFile, run);
    const isrc = provider?.isrcSupport();
    if (isrc) log(`Spotify: ${isrc.withIsrc} de ${isrc.seen} pistas vistas traían ISRC`);
    log(`${rows.length} canciones: ${JSON.stringify(outcomes)}${saved()}`);
    return 0;
  }

  if (command === 'import' && argument === 'report') {
    const run = await readJson<ImportRun>(runFile, { rows: [], runs: [] });
    if (run.rows.length === 0) throw new CatalogInputError('No hay una importación guardada');
    const report = renderReport(
      run,
      await repository.listWorks(),
      await readJson<LinkFile>(linkFile, {}),
    );
    if (values.out) await writeText(values.out, report);
    else log(report);
    return 0;
  }

  log(CATALOG_USAGE);
  return 1;
}

function correctableField(field: string | undefined): CorrectableField {
  const fields: CorrectableField[] = ['title', 'album', 'year', 'genre', 'work-mbid'];
  if (!fields.includes(field as CorrectableField)) {
    throw new CatalogInputError(`--field debe ser ${fields.join(', ')}`);
  }
  return field as CorrectableField;
}

/** Credenciales de la app (client credentials): solo lectura, nunca el token de usuario. */
async function spotifyLinks(env: NodeJS.ProcessEnv): Promise<LinkProvider> {
  const { createSpotifyLinkProvider } = await import('../links/spotify-link-provider.ts');
  const { createClientCredentialsProvider } = await import('../spotify/auth.ts');
  let clientId = env.SPOTIFY_CLIENT_ID;
  let clientSecret = env.SPOTIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    if (!env.AWS_PROFILE) {
      throw new CatalogInputError(
        '--spotify necesita SPOTIFY_CLIENT_ID y SPOTIFY_CLIENT_SECRET, o AWS_PROFILE',
      );
    }
    const { SSMClient } = await import('@aws-sdk/client-ssm');
    const { REGION, SSM_PREFIX } = await import('../../infra/delivery.ts');
    const { PARAMETER_KEYS, readParameters, SsmParameterStore } =
      await import('../config/parameters.ts');
    const parameters = await readParameters(
      new SsmParameterStore(new SSMClient({ region: REGION })),
      SSM_PREFIX,
      [PARAMETER_KEYS.spotifyClientId, PARAMETER_KEYS.spotifyClientSecret],
    );
    clientId = parameters.require(PARAMETER_KEYS.spotifyClientId);
    clientSecret = parameters.require(PARAMETER_KEYS.spotifyClientSecret);
  }
  return createSpotifyLinkProvider({
    tokens: createClientCredentialsProvider({ clientId, clientSecret }),
  });
}

/** Solo DynamoDB Local (loopback), con credenciales ficticias; crea la tabla si falta. */
/** Tabla en DynamoDB Local (solo loopback) compartida por las CLI de catálogo y editorial. */
export async function localDynamoTable(endpoint: string) {
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new CatalogInputError('--dynamodb-endpoint solo admite un DynamoDB Local en loopback');
  }
  const { CreateTableCommand, DynamoDBClient, ResourceInUseException } =
    await import('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
  const client = new DynamoDBClient({
    endpoint: url.origin,
    region: 'local',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  const tableName = 'daywave-catalog-local';
  try {
    await client.send(
      new CreateTableCommand({
        TableName: tableName,
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'date', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'date', KeyType: 'RANGE' },
        ],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    );
  } catch (error) {
    if (!(error instanceof ResourceInUseException)) throw error;
  }
  return { client: DynamoDBDocumentClient.from(client), tableName };
}

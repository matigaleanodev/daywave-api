/** Órdenes editoriales. Solo traducen argumentos: las reglas viven en los casos de uso. */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  InMemoryCatalogRepository,
  type CatalogSnapshot,
} from '../catalog/in-memory-repository.ts';
import { parseLinkFile, type ImportRow } from '../catalog/import.ts';
import { lock, readJson, writeJson } from '../catalog/local-store.ts';
import type { CatalogRepository } from '../catalog/repository.ts';
import { createEditorialService, EditorialError, type Command, type Outcome } from './service.ts';
import { InMemoryEditorialStore, type EditorialStore, type Item } from './store.ts';
import type { EditorialException, Evaluation, Notes } from './types.ts';
import { identificationFromOptions } from './identification.ts';
import { X_POST_MAX_WEIGHT } from '../x-posts/post-text.ts';
import { ALERTS_USAGE, runOperationsCommand } from './alerts-cli.ts';
import type { XPostView } from './x-note.ts';
import {
  withProtection,
  type ProtectionView,
  type ScheduledXPost,
  type XSchedule,
} from './x-schedule.ts';
import { availabilityReport, BANK_CLI_USAGE, runBankCommand } from './bank-cli.ts';
import { createProtectionReader } from './weekly-close.ts';
import {
  editorialRequest,
  usesEditorialApi,
  type AdminTransport,
} from '../admin/editorial-requests.ts';
import { AdminRequestError } from '../admin/signed-client.ts';
import { adminPath } from '../admin/route-table.ts';
import type { ProbeReport } from '../diagnostics/table-probe.ts';

export const EDITORIAL_USAGE = `Uso: node scripts/editorial.ts <orden>
  propose --work=W [--recording=R] [--notes-es=T] [--notes-en=T] [--rationale=T] [--date-bound=F]
  revise <entrada> [--recording=R] [--notes-es=T] [--notes-en=T] [--rationale=T] [--date-bound=F] [--approve]
  approve <entrada> [--accept=codigo,codigo]
  reject <entrada> --reason=M
  assign <fecha> <entrada>   | replace <fecha> <entrada>
      [--source-date=F --expected-source-version=N] [--override] [--accept=...] [--exception=E-1|E-2|E-3 --exception-reason=M --evidence=E --ephemeris=EF]
  postpone <fecha> --reason=M [--override]
  pin <fecha> | unpin <fecha>
  veto work|artist <id> --reason=M  | unveto work|artist <id> --reason=M
  works [--query=T --status=S --artist=A] | work <id>  (API protegida)
  work-add --title=T --artist=A [--album=D --year=N] --reason=M   (API protegida)
  work-correct <id> --field=title|album|year|genre|work-mbid --value=V --source=S --expected-version=N --reason=M
  work-enrich <id> --expected-version=N --reason=M   (MusicBrainz, ListenBrainz y Wikidata)
  link <grabacion> --identification=verified|accepted [--tolerate=motivo,motivo] [--override]   (API: --work=W --expected-version=N --expected-link-version=L)
      (identificación propia; nunca IDs, URI ni URL de Spotify. Tolerancias: duration-unknown, duration-mismatch, other-version, title-mismatch)
  revalidate   (reproyecta lo programado con el catálogo actual)
  entries | show <entrada> | calendar --from=F --to=F | why <fecha>
  probe table   (escrituras con condición imposible: dice si DynamoDB autoriza o niega, sin escribir)
  probe api   (API protegida: una lectura firmada y una petición sin firmar)
  history [--date=F] [--work=W] [--entry=E] [--year=N]
  load --file=programacion.json [--run=R] [--accept-file=revisiones.json] [--x-notes=notas.json]
      (catálogo, importación y enlaces de la sesión 05 en --dir; no llama a Spotify)
  x-note <entrada|fecha> [--text=T] [--approve] [--expected-x-revision=N]
  x-text <fecha>   (post de X completo, con peso y estado; también fechas futuras)
  x-next [--from=F] [--count=10]   (desde mañana en Buenos Aires; no publica nada)
  rollback --file=programacion.json [--run=R] --reason=M
  extra-add <fecha> --work=W [--recording=R] --publish-at=2027-03-10T15:00:00Z --notes-es=T --notes-en=T --reason=M
      [--ephemeris=EF] [--guide-version=G] [--prompt-version=P] [--exception=E-3 --exception-reason=M --evidence=E] [--accept=...]   (API protegida; solo por pedido de Mati)
  extras [--year=N | --from=F --to=F] | extra <fecha> <id>   (API protegida; incluye futuras)
${ALERTS_USAGE}
${BANK_CLI_USAGE}
Opciones: --write  --reason=M  --request-id=ID  --expected-revision=N  --json
Destino: --local [--dir=.tmp/catalog] | --dynamodb-endpoint=http://127.0.0.1:8000 | AWS_PROFILE
API protegida: ADMIN_API_URL (salida AdminApiUrl). Para modificar un día: --expected-version=N.
Aprobación/rechazo/corrección: --expected-revision=N. Las decisiones requieren --reason.
Carga, reversión y mantenimiento de infraestructura usan un perfil separado con acceso a DynamoDB.
Sin --write no se guarda nada (dry-run).`;

export interface EditorialBackend {
  store: EditorialStore;
  catalog: CatalogRepository;
}

export interface EditorialCliDependencies {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  now?: () => Date;
  /** Para pruebas y para la tabla desplegada (la compone el script). */
  backend?: (dynamodbEndpoint: string | undefined) => Promise<EditorialBackend>;
  remote?: AdminTransport;
  /** `probe table`: la sonda de escritura con las credenciales del proceso (la compone el script). */
  probeTable?: () => Promise<ProbeReport>;
  /** `probe api`: la petición sin firmar; en pruebas se reemplaza. */
  unsigned?: (url: string) => Promise<number>;
}

const options = {
  work: { type: 'string' },
  title: { type: 'string' },
  album: { type: 'string' },
  field: { type: 'string' },
  value: { type: 'string' },
  source: { type: 'string' },
  query: { type: 'string' },
  artist: { type: 'string' },
  recording: { type: 'string' },
  'notes-es': { type: 'string' },
  'notes-en': { type: 'string' },
  rationale: { type: 'string' },
  'date-bound': { type: 'string' },
  accept: { type: 'string' },
  approve: { type: 'boolean', default: false },
  override: { type: 'boolean', default: false },
  exception: { type: 'string' },
  'exception-reason': { type: 'string' },
  evidence: { type: 'string' },
  // Solo para rechazar con un mensaje claro: no se aceptan referencias de Spotify.
  spotify: { type: 'string' },
  identification: { type: 'string' },
  tolerate: { type: 'string' },
  from: { type: 'string' },
  to: { type: 'string' },
  date: { type: 'string' },
  entry: { type: 'string' },
  reason: { type: 'string' },
  'request-id': { type: 'string' },
  'expected-revision': { type: 'string' },
  'expected-version': { type: 'string' },
  'expected-link-version': { type: 'string' },
  year: { type: 'string' },
  'expected-entry-id': { type: 'string' },
  'source-date': { type: 'string' },
  'expected-source-version': { type: 'string' },
  json: { type: 'boolean', default: false },
  write: { type: 'boolean', default: false },
  local: { type: 'boolean', default: false },
  dir: { type: 'string', default: '.tmp/catalog' },
  'dynamodb-endpoint': { type: 'string' },
  file: { type: 'string' },
  run: { type: 'string' },
  'accept-file': { type: 'string' },
  'x-notes': { type: 'string' },
  text: { type: 'string' },
  count: { type: 'string' },
  'expected-x-revision': { type: 'string' },
  'publish-at': { type: 'string' },
  ephemeris: { type: 'string' },
  'guide-version': { type: 'string' },
  'prompt-version': { type: 'string' },
  level: { type: 'string' },
  status: { type: 'string' },
} as const;

export type EditorialCliValues = ReturnType<
  typeof parseArgs<{ options: typeof options }>
>['values'];

class UsageError extends Error {}

/** Identificación propia pedida por línea de órdenes; rechaza cualquier referencia de Spotify. */
function identificationFromCli(values: EditorialCliValues) {
  try {
    return identificationFromOptions(values);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

export async function localBackend(dir: string) {
  const catalog = new InMemoryCatalogRepository(
    await readJson<CatalogSnapshot>(path.join(dir, 'catalog.json'), {
      works: [],
      artists: [],
      xrefs: {},
    }),
  );
  const file = path.join(dir, 'editorial.json');
  const store = new InMemoryEditorialStore(await readJson<Item[]>(file, []), async (pk, id) => {
    const work = pk === 'WORK' ? await catalog.getWork(id) : null;
    return work && { pk, date: id, version: work.version, data: work };
  });
  return { store, catalog, persist: () => writeJson(file, store.snapshot()) };
}

/** Revisiones aceptadas por escrito: por fecha o `reserva-N`, una lista de códigos. */
function acceptedReviews(json: unknown): Record<string, string[]> {
  const valid =
    typeof json === 'object' &&
    json !== null &&
    !Array.isArray(json) &&
    Object.values(json).every(
      (codes) => Array.isArray(codes) && codes.every((c) => typeof c === 'string' && c.trim()),
    );
  if (!valid) {
    throw new UsageError(
      'El archivo de aceptaciones debe tener, por fecha o reserva, una lista de códigos',
    );
  }
  return json as Record<string, string[]>;
}

export async function runEditorialCli(
  argv: string[],
  dependencies: EditorialCliDependencies,
): Promise<number> {
  const { env, log, now } = dependencies;
  let release: (() => Promise<void>) | undefined;
  try {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options });
    const [name, first, second] = positionals;
    if (!name || name === 'help') {
      log(EDITORIAL_USAGE);
      return 0;
    }
    const need = (value: string | undefined, what: string) => {
      if (!value) throw new UsageError(`Falta ${what}`);
      return value;
    };

    if (name === 'probe') {
      if (values.local || values['dynamodb-endpoint']) {
        throw new UsageError(
          'probe apunta siempre a la tabla desplegada: no admite --local ni --dynamodb-endpoint',
        );
      }
      if (first === 'table') {
        // Sin perfil ni OIDC explícitos, las credenciales ambientales de otra tarea podrían decidir la identidad.
        const oidc = env.GITHUB_ACTIONS === 'true' && !!env.AWS_ACCESS_KEY_ID;
        if (!env.AWS_PROFILE && !oidc) throw new UsageError('Indicar un AWS_PROFILE autorizado');
        if (!dependencies.probeTable)
          throw new UsageError('Sin acceso a DynamoDB desde esta llamada');
        const report = await dependencies.probeTable();
        log(JSON.stringify(report, null, 2));
        // Una escritura real o una respuesta que no prueba nada invalidan la sonda.
        return report.summary['unexpected-success'] + report.summary.inconclusive > 0 ? 1 : 0;
      }
      if (first === 'api') {
        if (!env.AWS_PROFILE) throw new UsageError('Indicar un AWS_PROFILE autorizado');
        if (!dependencies.remote || !env.ADMIN_API_URL) {
          throw new UsageError('Falta ADMIN_API_URL (salida AdminApiUrl)');
        }
        const signed = await dependencies.remote({ method: 'GET', path: '/works' }).then(
          () => 200,
          (error: unknown) => (error instanceof AdminRequestError ? error.status : 0),
        );
        const target = new URL(adminPath('/works'), env.ADMIN_API_URL).toString();
        const unsigned = await (
          dependencies.unsigned ?? ((url) => fetch(url).then((r) => r.status))
        )(target).catch(() => 0);
        log(JSON.stringify({ signedHttpStatus: signed, unsignedHttpStatus: unsigned }, null, 2));
        return signed === 200 && (unsigned === 401 || unsigned === 403) ? 0 : 1;
      }
      throw new UsageError('Uso: probe table | probe api');
    }
    if (
      dependencies.remote &&
      !values.local &&
      !values['dynamodb-endpoint'] &&
      usesEditorialApi(name, first)
    ) {
      if (!env.AWS_PROFILE) throw new UsageError('Indicar un AWS_PROFILE autorizado');
      const request = editorialRequest([name, first, second], values);
      const response = await dependencies.remote(request);
      if (!values.json && name === 'x-text')
        log(renderXPost((response as { data: XPostView }).data));
      else if (!values.json && name === 'x-next')
        log(renderXNext((response as { data: XSchedule }).data));
      else log(JSON.stringify(response, null, 2));
      return 0;
    }
    let backend: EditorialBackend;
    let persist = async () => {};
    if (values.local) {
      if (values.write) release = await lock(values.dir);
      ({ persist, ...backend } = await localBackend(values.dir));
    } else {
      // En GitHub Actions las credenciales OIDC llegan por variables de entorno, sin perfil.
      const oidc = env.GITHUB_ACTIONS === 'true' && !!env.AWS_ACCESS_KEY_ID;
      if (!values['dynamodb-endpoint'] && !env.AWS_PROFILE && !oidc) {
        throw new UsageError('Indicar --local, --dynamodb-endpoint o un AWS_PROFILE autorizado');
      }
      if (!dependencies.backend) throw new UsageError('Sin acceso a DynamoDB desde esta llamada');
      backend = await dependencies.backend(values['dynamodb-endpoint']);
    }
    if (name === 'alerts' || name === 'tick') {
      const code = await runOperationsCommand(name, [first, second], {
        store: backend.store,
        ...(now && { now }),
        values,
        log,
      });
      if (values.write) await persist();
      return code;
    }
    const service = createEditorialService({ ...backend, ...(now && { now }) });

    const command: Command = {
      dryRun: !values.write,
      ...(values.reason !== undefined && { reason: values.reason }),
      ...(values['request-id'] !== undefined && { requestId: values['request-id'] }),
    };
    const notes: Notes = {
      ...(values['notes-es'] !== undefined && { es: values['notes-es'] }),
      ...(values['notes-en'] !== undefined && { en: values['notes-en'] }),
    };
    const content = {
      ...(values.recording !== undefined && { recordingId: values.recording }),
      ...(Object.keys(notes).length > 0 && { notes }),
      ...(values.rationale !== undefined && { rationale: values.rationale }),
      ...(values['date-bound'] !== undefined && { dateBound: values['date-bound'] }),
    };
    const accept = values.accept?.split(',').filter(Boolean) ?? [];
    const revision =
      values['expected-revision'] === undefined
        ? {}
        : { expectedRevision: Number(values['expected-revision']) };
    const exception: EditorialException | undefined =
      values.exception === undefined
        ? undefined
        : {
            kind: values.exception as EditorialException['kind'],
            reason: values['exception-reason'] ?? '',
            ...(values.evidence !== undefined && { evidence: values.evidence }),
          };

    const operations: Record<string, () => Promise<unknown>> = {
      propose: () => service.propose({ workId: need(values.work, '--work'), ...content }, command),
      revise: () =>
        service.revise(
          need(first, 'la entrada'),
          { ...content, ...revision, approve: values.approve },
          command,
        ),
      approve: () => service.approve(need(first, 'la entrada'), { accept, ...revision }, command),
      reject: () => service.reject(need(first, 'la entrada'), command),
      assign: () => assign(false),
      replace: () => assign(true),
      postpone: () => {
        need(values.reason, '--reason');
        return service.postpone(need(first, 'la fecha'), { override: values.override }, command);
      },
      pin: () => service.setPinned(need(first, 'la fecha'), true, command),
      unpin: () => service.setPinned(need(first, 'la fecha'), false, command),
      veto: () => veto(true),
      unveto: () => veto(false),
      link: () =>
        service.link(need(first, 'la grabación'), identificationFromCli(values), command, {
          override: values.override,
        }),
      revalidate: () => service.revalidate(command),
      entries: () => service.entries(),
      show: () => service.show(need(first, 'la entrada')),
      calendar: () => service.calendar(need(values.from, '--from'), need(values.to, '--to')),
      why: () => service.why(need(first, 'la fecha')),
      'x-note': () => {
        if (values.text === undefined && !values.approve) {
          throw new UsageError('Indicar --text, --approve o ambos');
        }
        return service.setXNote(
          need(first, 'la entrada o la fecha'),
          {
            ...(values.text !== undefined && { text: values.text }),
            ...(values.approve && { approve: true }),
            ...(values['expected-x-revision'] !== undefined && {
              expectedXRevision: integer(values['expected-x-revision'], '--expected-x-revision'),
            }),
          },
          command,
        );
      },
      'x-text': () => service.xPost(need(first ?? values.date, 'la fecha')),
      'x-next': async () =>
        withProtection(
          await service.xNext({
            ...(values.from !== undefined && { from: values.from }),
            ...(values.count !== undefined && { count: integer(values.count, '--count') }),
          }),
          await xProtection(backend, now),
        ),
      bank: () => runBankCommand({ ...backend, ...(now && { now }) }, [first, second], command),
      availability: () => availabilityReport({ ...backend, ...(now && { now }) }),
      history: () =>
        service.history({
          ...(values.year !== undefined && { year: integer(values.year, '--year') }),
          ...(values.date !== undefined && { date: values.date }),
          ...(values.work !== undefined && { workId: values.work }),
          ...(values.entry !== undefined && { entryId: values.entry }),
        }),
    };
    function integer(value: string, what: string) {
      if (!/^\d+$/.test(value)) throw new UsageError(`${what} debe ser un número entero`);
      return Number(value);
    }
    function assign(replace: boolean) {
      return service.assign(
        need(first, 'la fecha'),
        need(second, 'la entrada'),
        { replace, override: values.override, accept, ...(exception && { exception }) },
        command,
      );
    }
    function veto(active: boolean) {
      if (first !== 'work' && first !== 'artist') throw new UsageError('Indicar work o artist');
      return service.setVeto(first, need(second, 'el identificador'), active, command);
    }

    if (name === 'load' || name === 'rollback') {
      const file = need(values.file, '--file');
      if (name === 'rollback') need(values.reason, '--reason');
      // Los identificadores de cada paso salen de --run y las revisiones, de --accept-file.
      if (values['request-id'] !== undefined || values.accept !== undefined) {
        throw new UsageError(`${name} no usa --request-id ni --accept: ver --run y --accept-file`);
      }
      const {
        loadSchedule,
        parseSchedule,
        parseXNotes,
        renderLoadReport,
        renderRollbackReport,
        rollbackSchedule,
      } = await import('./load.ts');
      const input = {
        run: values.run ?? path.basename(file, path.extname(file)),
        schedule: parseSchedule(JSON.parse(await readFile(file, 'utf8'))),
        rows: (
          await readJson<{ rows: ImportRow[] }>(path.join(values.dir, 'import-run.json'), {
            rows: [],
          })
        ).rows,
        links: parseLinkFile(
          await readJson<unknown>(path.join(values.dir, 'spotify-links.json'), {}),
        ),
        source: await readJson<CatalogSnapshot>(path.join(values.dir, 'catalog.json'), {
          works: [],
          artists: [],
          xrefs: {},
        }),
        ...(values['accept-file'] && {
          accepted: acceptedReviews(JSON.parse(await readFile(values['accept-file'], 'utf8'))),
        }),
        ...(values['x-notes'] && {
          xNotes: parseXNotes(JSON.parse(await readFile(values['x-notes'], 'utf8'))),
        }),
      };
      const target = { ...backend, ...(now && { now }) };
      const report =
        name === 'load'
          ? await loadSchedule(target, input, { write: values.write })
          : await rollbackSchedule(target, input, { write: values.write, reason: values.reason! });
      if (values.write) await persist();
      if (values.json) log(JSON.stringify(report, null, 2));
      else if ('complete' in report) log(renderLoadReport(report));
      else log(renderRollbackReport(report));
      const failed =
        'complete' in report
          ? !report.complete
          : // Todo lo que no quedó revertido o sin cambios queda para revisar a mano.
            [...report.dates, ...report.reserves].some(
              (i) => i.status !== 'reverted' && i.status !== 'absent',
            );
      return failed ? 2 : 0;
    }

    const operation = Object.hasOwn(operations, name) ? operations[name] : undefined;
    if (!operation) throw new UsageError(`Orden desconocida: ${name}`);
    const result = await operation();
    if (values.write) await persist();
    if (!values.json && name === 'x-text') log(renderXPost(result as XPostView));
    else if (!values.json && name === 'x-next') log(renderXNext(result as XSchedule));
    else if (values.json || !isOutcome(result)) log(JSON.stringify(result, null, 2));
    else print(result, log);
    return 0;
  } catch (error) {
    if (error instanceof AdminRequestError) {
      log(JSON.stringify(error.body, null, 2));
      if (error.status === 409 && error.code === 'VERSION_CONFLICT') return 3;
      return [409, 410, 422, 423].includes(error.status) ? 2 : 1;
    }
    if (error instanceof EditorialError) {
      log(`${error.code}: ${error.message}`);
      if (error.evaluation) printEvaluation(error.evaluation, log);
      if (error.code === 'VERSION_CONFLICT') return 3;
      return error.code === 'INVALID' || error.code === 'NOT_FOUND' ? 1 : 2;
    }
    log(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return 1;
  } finally {
    await release?.();
  }
}

const isOutcome = (value: unknown): value is Outcome<unknown> =>
  typeof value === 'object' && value !== null && 'dryRun' in value && 'requestId' in value;

function printEvaluation(evaluation: Evaluation, log: (line: string) => void) {
  const groups = [
    ['bloqueo', evaluation.blocking],
    ['revisión', evaluation.review],
    ['advertencia', evaluation.warnings],
    ['excepción', evaluation.evaluated.filter((r) => r.outcome === 'excepted')],
  ] as const;
  for (const [label, rules] of groups) {
    for (const r of rules) log(`  ${label} ${r.rule} [${r.code}] ${r.message}`);
  }
  log(`  política ${evaluation.rulesVersion} · ${evaluation.evaluated.length} reglas evaluadas`);
}

function print(outcome: Outcome<unknown>, log: (line: string) => void) {
  log(
    outcome.replayed
      ? 'repetida: se devuelve el resultado guardado'
      : outcome.dryRun
        ? 'dry-run: nada guardado (agregar --write)'
        : 'guardado',
  );
  log(JSON.stringify(outcome.data, null, 2));
  if (outcome.evaluation) printEvaluation(outcome.evaluation, log);
  for (const p of outcome.publication ?? []) {
    log(
      `  ${p.date}: ${p.published ? 'en la proyección pública' : 'fuera de la proyección'}${p.pending.length > 0 ? ` (pendiente: ${p.pending.join(', ')})` : ''}`,
    );
  }
  for (const warning of outcome.warnings) log(`  aviso: ${warning}`);
  log(`requestId ${outcome.requestId}`);
}

const PROTECTION: Record<ScheduledXPost['protection'], string> = {
  visible: 'fecha visible',
  protected: 'fecha protegida',
  provisional: 'fecha provisoria',
  unknown: 'protección sin leer',
};

/** Protección de las fechas según el cierre semanal; sin lectura, `unknown`. */
async function xProtection(
  backend: EditorialBackend,
  now?: () => Date,
): Promise<ProtectionView | undefined> {
  return createProtectionReader({ store: backend.store, ...(now && { now }) })();
}

const X_STATUS: Record<XPostView['status'], string> = {
  approved: 'aprobada',
  pending: 'pendiente de aprobación',
  invalid: 'inválida',
  incomplete: 'incompleta',
};

/** Post de una fecha, legible para programarlo a mano. */
export function renderXPost(post: XPostView | ScheduledXPost): string {
  const who = post.title ? `${post.title} · ${post.artist}` : 'sin edición';
  const facts = [
    X_STATUS[post.status],
    post.ready ? 'lista para programar' : 'NO programar',
    post.weight !== undefined && `peso ${post.weight}/${X_POST_MAX_WEIGHT}`,
    'protection' in post && PROTECTION[post.protection],
  ].filter(Boolean);
  const lines = [`${post.date} · ${post.folio} · ${who}`, facts.join(' · ')];
  if (post.issues.length > 0) lines.push(`problemas: ${post.issues.join('; ')}`);
  if (post.blockers.length > 0) lines.push(`edición pendiente: ${post.blockers.join(', ')}`);
  if (post.text !== undefined) lines.push('', post.text);
  return lines.join('\n');
}

export function renderXNext(next: XSchedule): string {
  const s = next.summary;
  const protection = next.protectedThrough
    ? `Protegidas hasta ${next.protectedThrough} (último cierre semanal): ${s.protected} protegidas · ${s.provisional} provisorias${s.visible > 0 ? ` · ${s.visible} visibles` : ''}`
    : 'Protección de las fechas: sin lectura del cierre semanal.';
  return [
    `Próximas publicaciones de X: ${next.from} → ${next.to} (${next.timeZone})`,
    `${next.posts.length} fechas · ${s.ready} listas para programar · ${s.approved} aprobadas · ${s.pending} pendientes · ${s.invalid} inválidas · ${s.incomplete} incompletas`,
    protection,
    'Solo consulta: nada se publica ni cambia la visibilidad pública.',
    ...next.posts.flatMap((post) => ['', '────────', renderXPost(post)]),
  ].join('\n');
}

/** Órdenes editoriales. Solo traducen argumentos: las reglas viven en los casos de uso. */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  InMemoryCatalogRepository,
  type CatalogSnapshot,
} from '../catalog/in-memory-repository.ts';
import type { ImportRow, LinkFile } from '../catalog/import.ts';
import { lock, readJson, writeJson } from '../catalog/local-store.ts';
import type { CatalogRepository } from '../catalog/repository.ts';
import { createEditorialService, EditorialError, type Command, type Outcome } from './service.ts';
import { InMemoryEditorialStore, type EditorialStore, type Item } from './store.ts';
import type { EditorialException, Evaluation, Notes } from './types.ts';

export const EDITORIAL_USAGE = `Uso: node scripts/editorial.ts <orden>
  propose --work=W [--recording=R] [--notes-es=T] [--notes-en=T] [--rationale=T] [--date-bound=F]
  revise <entrada> [--recording=R] [--notes-es=T] [--notes-en=T] [--rationale=T] [--date-bound=F] [--approve]
  approve <entrada> [--accept=codigo,codigo]
  reject <entrada> --reason=M
  assign <fecha> <entrada>   | replace <fecha> <entrada>
      [--override] [--accept=...] [--exception=E-1|E-2|E-3 --exception-reason=M --evidence=E]
  postpone <fecha> --reason=M [--override]
  pin <fecha> | unpin <fecha>
  veto work|artist <id> --reason=M  | unveto work|artist <id> --reason=M
  link <grabacion> --spotify=<url o ID> [--override]   (solo registra: no llama a Spotify)
  revalidate   (reproyecta lo programado con el catálogo actual)
  entries | show <entrada> | calendar --from=F --to=F | why <fecha>
  history [--date=F] [--work=W] [--entry=E]
  load --file=programacion.json [--run=R] [--accept-file=revisiones.json]
      (catálogo, importación y enlaces de la sesión 05 en --dir; no llama a Spotify)
  rollback --file=programacion.json [--run=R] --reason=M
Opciones: --write  --reason=M  --request-id=ID  --expected-revision=N  --json
Destino: --local [--dir=.tmp/catalog] | --dynamodb-endpoint=http://127.0.0.1:8000 | AWS_PROFILE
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
}

const options = {
  work: { type: 'string' },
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
  spotify: { type: 'string' },
  from: { type: 'string' },
  to: { type: 'string' },
  date: { type: 'string' },
  entry: { type: 'string' },
  reason: { type: 'string' },
  'request-id': { type: 'string' },
  'expected-revision': { type: 'string' },
  json: { type: 'boolean', default: false },
  write: { type: 'boolean', default: false },
  local: { type: 'boolean', default: false },
  dir: { type: 'string', default: '.tmp/catalog' },
  'dynamodb-endpoint': { type: 'string' },
  file: { type: 'string' },
  run: { type: 'string' },
  'accept-file': { type: 'string' },
} as const;

class UsageError extends Error {}

const trackIdOf = (value: string) =>
  /^(?:https:\/\/open\.spotify\.com\/track\/)?([A-Za-z0-9]{22})(?:\?.*)?$/.exec(value)?.[1] ??
  value;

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

    let backend: EditorialBackend;
    let persist = async () => {};
    if (values.local) {
      if (values.write) release = await lock(values.dir);
      ({ persist, ...backend } = await localBackend(values.dir));
    } else {
      if (!values['dynamodb-endpoint'] && !env.AWS_PROFILE) {
        throw new UsageError('Indicar --local, --dynamodb-endpoint o un AWS_PROFILE autorizado');
      }
      if (!dependencies.backend) throw new UsageError('Sin acceso a DynamoDB desde esta llamada');
      backend = await dependencies.backend(values['dynamodb-endpoint']);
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
        service.link(
          need(first, 'la grabación'),
          trackIdOf(need(values.spotify, '--spotify')),
          command,
          { override: values.override },
        ),
      revalidate: () => service.revalidate(command),
      entries: () => service.entries(),
      show: () => service.show(need(first, 'la entrada')),
      calendar: () => service.calendar(need(values.from, '--from'), need(values.to, '--to')),
      why: () => service.why(need(first, 'la fecha')),
      history: () =>
        service.history({
          ...(values.date !== undefined && { date: values.date }),
          ...(values.work !== undefined && { workId: values.work }),
          ...(values.entry !== undefined && { entryId: values.entry }),
        }),
    };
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
        links: await readJson<LinkFile>(path.join(values.dir, 'spotify-links.json'), {}),
        source: await readJson<CatalogSnapshot>(path.join(values.dir, 'catalog.json'), {
          works: [],
          artists: [],
          xrefs: {},
        }),
        ...(values['accept-file'] && {
          accepted: acceptedReviews(JSON.parse(await readFile(values['accept-file'], 'utf8'))),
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
    if (values.json || !isOutcome(result)) log(JSON.stringify(result, null, 2));
    else print(result, log);
    return 0;
  } catch (error) {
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

/**
 * Comando del curador en modo sombra. Solo traduce argumentos: el curador lee el modelo editorial
 * y escribe en `SHADOW#`; la guía la publica Mati. Sin `--write` no se guarda nada.
 */
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { CatalogRepository } from '../catalog/repository.ts';
import { lock } from '../catalog/local-store.ts';
import { localBackend } from '../editorial/cli.ts';
import type { EditorialStore } from '../editorial/store.ts';
import { createEphemerisRepository } from '../ephemeris/repository.ts';
import { isIsoDate } from '../shared/dates.ts';
import { activeGuide, draftGuide, GuideError, listGuides, publishGuide } from './guide.ts';
import { ScriptedCuratorModel, type CuratorModel, type ScriptedAnswer } from './model.ts';
import { runShadow, type NoteStage, type Selector, type ShadowOutcome } from './run.ts';
import {
  getShadowRun,
  listShadowRuns,
  proposalsForDate,
  runProposals,
  ShadowBoundaryError,
  ShadowRunConflictError,
  ShadowWriter,
} from './shadow-store.ts';
import { datesBetween } from './context.ts';
import { defaultStages } from './stages.ts';
import type { ShadowProposal, ShadowRun } from './types.ts';
import {
  EVALUATION_OPTIONS,
  EVALUATION_USAGE,
  EvaluationUsageError,
  runEvaluationCommand,
} from './evaluation/cli.ts';

export const CURATOR_USAGE = `Uso: node scripts/curator.ts <orden>
  shadow --from=F --to=F [--run=R] [--guide-file=guia.md] [--model-file=respuestas.json]
      Corrida en sombra: propone y redacta sin tocar la programación. Solo escribe SHADOW#.
  runs | run <id> [--json] | proposals <fecha> [--json]
  guide show | guide list | guide publish --file=guia.md --reason=M
      Publicar la guía es una decisión de Mati: crea una versión inmutable y la activa.
${EVALUATION_USAGE}
Opciones: --write  --json
Destino: --local [--dir=.tmp/catalog] | --dynamodb-endpoint=http://127.0.0.1:8000 | AWS_PROFILE
Modelo: esta etapa no trae un adaptador real; --model-file usa respuestas guionadas (ensayo,
  que con --write solo se guarda en --local o --dynamodb-endpoint).
Sin --write no se guarda nada (dry-run).`;

const options = {
  from: { type: 'string' },
  to: { type: 'string' },
  run: { type: 'string' },
  file: { type: 'string' },
  reason: { type: 'string' },
  'guide-file': { type: 'string' },
  'model-file': { type: 'string' },
  json: { type: 'boolean', default: false },
  write: { type: 'boolean', default: false },
  local: { type: 'boolean', default: false },
  dir: { type: 'string', default: '.tmp/catalog' },
  'dynamodb-endpoint': { type: 'string' },
  ...EVALUATION_OPTIONS,
} as const;

class UsageError extends Error {}

export interface CuratorBackend {
  store: EditorialStore;
  catalog: CatalogRepository;
}

export interface CuratorCliDependencies {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  now?: () => Date;
  backend?: (dynamodbEndpoint: string | undefined) => Promise<CuratorBackend>;
  /** Adaptador del modelo; sin él solo funciona `--model-file`. */
  model?: CuratorModel;
  stages?: () => { selector: Selector; notes: NoteStage };
  readText?: (file: string) => Promise<string>;
}

async function scriptedModel(text: string): Promise<CuratorModel> {
  const json = JSON.parse(text) as unknown;
  const valid =
    typeof json === 'object' &&
    json !== null &&
    !Array.isArray(json) &&
    Object.entries(json).every(
      ([key, value]) => ['select', 'draft', 'verify'].includes(key) && Array.isArray(value),
    );
  if (!valid) {
    throw new UsageError('El archivo del modelo debe tener listas "select", "draft" y "verify"');
  }
  return Promise.resolve(
    new ScriptedCuratorModel(json as Record<string, ScriptedAnswer[]>, 'scripted-file'),
  );
}

function renderProposal(p: ShadowProposal): string {
  const song = p.candidate ? `${p.candidate.title} — ${p.candidate.artist}` : '(sin candidata)';
  const lines = [`${p.date}  ${p.status.padEnd(17)} ${song}`];
  const review = p.validation?.review.map((r) => r.code) ?? [];
  const blocking = p.validation?.blocking.map((r) => r.code) ?? [];
  if (blocking.length > 0) lines.push(`    bloquea: ${blocking.join(', ')}`);
  if (review.length > 0) lines.push(`    revisión: ${review.join(', ')}`);
  const flagged = p.verification?.findings.filter((f) => f.severity === 'block') ?? [];
  if (flagged.length > 0)
    lines.push(`    notas marcadas: ${flagged.map((f) => f.kind).join(', ')}`);
  if (p.candidate?.unfamiliar) lines.push('    el modelo no conoce bien la canción');
  if (p.scheduled) lines.push(`    programada hoy: ${p.scheduled.workId}`);
  for (const error of p.errors) lines.push(`    error: ${error}`);
  return lines.join('\n');
}

function renderRun(run: ShadowRun, proposals: ShadowProposal[]): string {
  const m = run.metrics;
  return [
    `corrida ${run.runId}  ${run.from} → ${run.to}`,
    `versiones: reglas ${run.versions.rules} · guía ${run.versions.guide} · plantillas ${run.versions.prompt} · modelo ${run.versions.model}`,
    `propuestas ${m.proposed} · revisión ${m.needsReview} · frenadas por reglas ${m.rejectedByRules} · fallidas ${m.failed}`,
    `violaciones duras ${m.hardRuleViolations} · afirmaciones sin respaldo ${m.unsupportedClaims} · re-redacciones ${m.redrafts}`,
    `llamadas ${m.usage.calls} · tokens ${m.usage.inputTokens}/${m.usage.outputTokens}`,
    ...proposals.map(renderProposal),
  ].join('\n');
}

export async function runCuratorCli(
  argv: string[],
  dependencies: CuratorCliDependencies,
): Promise<number> {
  const { env, log, now } = dependencies;
  const readText = dependencies.readText ?? ((file: string) => readFile(file, 'utf8'));
  let release: (() => Promise<void>) | undefined;
  try {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options });
    const [name, first] = positionals;
    if (!name || name === 'help') {
      log(CURATOR_USAGE);
      return 0;
    }
    const need = (value: string | undefined, what: string) => {
      if (!value) throw new UsageError(`Falta ${what}`);
      return value;
    };
    const date = (value: string | undefined, what: string) => {
      const v = need(value, what);
      if (!isIsoDate(v)) throw new UsageError(`${what} debe ser una fecha AAAA-MM-DD`);
      return v;
    };

    // Un ensayo (respuestas guionadas o guía sin publicar) no se guarda en la tabla real: lo que
    // entra en SHADOW# no se puede borrar y ensuciaría el período de observación.
    const rehearsal = values['model-file'] || values['guide-file'];
    const local = values.local || values['dynamodb-endpoint'];
    if (name === 'shadow' && values.write && rehearsal && !local) {
      throw new UsageError(
        '--write con --model-file o --guide-file solo con --local o --dynamodb-endpoint (ensayo)',
      );
    }

    let backend: CuratorBackend;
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
    const { store, catalog } = backend;
    const print = (data: unknown, text: string) =>
      log(values.json ? JSON.stringify(data, null, 2) : text);

    if (name === 'guide') {
      if (first === 'show') {
        const guide = await activeGuide(store);
        print(
          guide,
          guide ? `guía ${guide.version} (${guide.hash})\n\n${guide.markdown}` : 'sin guía activa',
        );
        return 0;
      }
      if (first === 'list') {
        const guides = await listGuides(store);
        print(
          guides,
          guides.map((g) => `${g.version}  ${g.publishedAt}  ${g.hash}  ${g.reason}`).join('\n') ||
            'sin guías',
        );
        return 0;
      }
      if (first === 'publish') {
        const file = need(values.file, '--file');
        const result = await publishGuide(
          store,
          {
            markdown: await readText(file),
            reason: need(values.reason, '--reason'),
            actor: 'mati',
            source: file,
            dryRun: !values.write,
          },
          now,
        );
        if (values.write && !result.unchanged) await persist();
        print(
          result,
          result.unchanged
            ? `sin cambios: ${result.guide.version} ya es la guía activa`
            : `${result.dryRun ? 'dry-run: se publicaría' : 'publicada'} ${result.guide.version} (${result.guide.hash})`,
        );
        return 0;
      }
      throw new UsageError('guide show | guide list | guide publish');
    }

    if (name === 'review' || name === 'report') {
      return await runEvaluationCommand(name, first, values, {
        store,
        catalog,
        persist,
        ...(now && { now }),
        print,
        need,
        date,
      });
    }

    if (name === 'runs') {
      const runs = await listShadowRuns(store);
      print(
        runs,
        runs
          .map(
            (r) =>
              `${r.runId}  ${r.from} → ${r.to}  propuestas ${r.metrics.proposed}/${r.metrics.dates}`,
          )
          .join('\n') || 'sin corridas',
      );
      return 0;
    }
    if (name === 'run') {
      const run = await getShadowRun(store, need(first, 'el identificador de corrida'));
      if (!run) throw new UsageError(`No existe la corrida ${first}`);
      const proposals = await runProposals(store, run, datesBetween(run.from, run.to));
      print({ run, proposals }, renderRun(run, proposals));
      return 0;
    }
    if (name === 'proposals') {
      const proposals = await proposalsForDate(store, date(first, 'la fecha'));
      print(
        proposals,
        proposals.map((p) => `${p.runId}\n${renderProposal(p)}`).join('\n') || 'sin propuestas',
      );
      return 0;
    }
    if (name === 'shadow') {
      const from = date(values.from, '--from');
      const to = date(values.to, '--to');
      if (from > to) throw new UsageError('--from no puede ser posterior a --to');
      const model = values['model-file']
        ? await scriptedModel(await readText(values['model-file']))
        : dependencies.model;
      if (!model) {
        throw new UsageError(
          'Falta el modelo: esta etapa no tiene adaptador real (usar --model-file para ensayar)',
        );
      }
      const guide = values['guide-file']
        ? draftGuide(await readText(values['guide-file']))
        : undefined;
      const { selector, notes } = (dependencies.stages ?? defaultStages)();
      const outcome: ShadowOutcome = await runShadow(
        {
          reader: store,
          ...(values.write && { writer: new ShadowWriter(store) }),
          catalog,
          ephemerides: createEphemerisRepository(store),
          model,
          selector,
          notes,
          ...(now && { now }),
        },
        { from, to, ...(values.run && { runId: values.run }), ...(guide && { guide }) },
      );
      if (outcome.written) await persist();
      const header = outcome.replayed
        ? 'corrida ya registrada (sin llamar al modelo)'
        : outcome.written
          ? 'corrida registrada en SHADOW'
          : 'dry-run: no se guardó nada';
      print(outcome, `${header}\n${renderRun(outcome.run, outcome.proposals)}`);
      return 0;
    }
    throw new UsageError(`Orden desconocida: ${name}`);
  } catch (error) {
    if (
      error instanceof UsageError ||
      error instanceof EvaluationUsageError ||
      error instanceof GuideError ||
      error instanceof RangeError ||
      error instanceof ShadowRunConflictError ||
      error instanceof ShadowBoundaryError
    ) {
      log(`error: ${error.message}`);
      return 2;
    }
    throw error;
  } finally {
    await release?.();
  }
}

/**
 * Corrida del curador en modo sombra. Lee el modelo editorial (solo lectura), arma el contexto,
 * selecciona y redacta por fecha con etapas inyectables y registra todo en `SHADOW#`. Nunca
 * aprueba, asigna, publica ni crea extraordinarias: no tiene con qué hacerlo.
 */
import { createHash } from 'node:crypto';
import type { CatalogRepository } from '../catalog/repository.ts';
import type { EditorialStore } from '../editorial/store.ts';
import type { Day, Entry } from '../editorial/types.ts';
import { RULES_VERSION } from '../editorial/types.ts';
import type { EphemerisRepository } from '../ephemeris/repository.ts';
import type { IsoDate } from '../shared/dates.ts';
import { buildCuratorContext, contextHashOf, type CuratorContext } from './context.ts';
import { activeGuide, GuideError, type EditorialReader, type GuideSnapshot } from './guide.ts';
import { guardedModel, type CuratorModel, type GuardedModel } from './model.ts';
import { readOnlyCatalog, readOnlyStore } from './read-only.ts';
import {
  getShadowRun,
  recordShadowRun,
  RUN_ID_PATTERN,
  runProposals,
  ShadowRunConflictError,
  storedProposal,
  type ShadowWriter,
} from './shadow-store.ts';
import {
  PROMPT_VERSION,
  SHADOW_SCHEMA_VERSION,
  type CuratorCandidate,
  type CuratorVersions,
  type DraftNotes,
  type FactSheet,
  type NoteVerification,
  type ProposalStatus,
  type ShadowMetrics,
  type ShadowProposal,
  type ShadowRun,
  type ValidationOutcome,
} from './types.ts';

export interface StageEnv {
  model: GuardedModel;
  context: CuratorContext;
  versions: CuratorVersions;
  /** Fachada de solo lectura: `commit` lanza. Para simular, envolver en `OverlayCatalog`. */
  catalog: CatalogRepository;
  /** Fachada de solo lectura: `transact` lanza. Para simular, envolver en `OverlayEditorialStore`. */
  reader: EditorialStore;
}

export interface SelectionInput {
  date: IsoDate;
  /** Propuestas anteriores de esta misma corrida: cuentan para las ventanas (D-1, D-2…). */
  earlier: readonly ShadowProposal[];
}

export interface SelectionResult {
  candidate?: CuratorCandidate;
  factSheet?: FactSheet;
  validation?: ValidationOutcome;
  alternatives: ShadowProposal['alternatives'];
  errors: string[];
}

/** Hilo 2: investiga, elige, justifica y valida con los casos de uso existentes (dry-run). */
export interface Selector {
  select(input: SelectionInput, env: StageEnv): Promise<SelectionResult>;
}

export interface NotesInput {
  date: IsoDate;
  candidate: CuratorCandidate;
  factSheet: FactSheet;
}

/** Hilo 3: redacta ES/EN, verifica afirmaciones y re-redacta una vez si hace falta. */
export interface NoteStage {
  draft(
    input: NotesInput,
    env: StageEnv,
  ): Promise<{ notes: DraftNotes; verification: NoteVerification }>;
}

export class StageNotAvailableError extends Error {
  constructor(stage: string) {
    super(`Curator stage not available: ${stage}`);
    this.name = 'StageNotAvailableError';
  }
}

export interface ShadowDependencies {
  reader: EditorialReader;
  /** Única escritura posible; ausente en un dry-run. */
  writer?: ShadowWriter;
  catalog: CatalogRepository;
  ephemerides: EphemerisRepository;
  model: CuratorModel;
  selector: Selector;
  notes: NoteStage;
  now?: () => Date;
}

export interface ShadowRequest {
  from: IsoDate;
  to: IsoDate;
  runId?: string;
  /** Guía sin publicar para ensayar; por defecto, la guía activa. */
  guide?: GuideSnapshot;
}

export interface ShadowOutcome {
  run: ShadowRun;
  proposals: ShadowProposal[];
  /** La corrida ya existía con la misma entrada: no se llamó al modelo. */
  replayed: boolean;
  written: boolean;
  /** Fechas de una corrida cortada que se reutilizaron sin llamar al modelo. */
  resumed: number;
}

const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Estado derivado de forma determinista: el modelo no decide si algo queda propuesto. */
export function statusOf(proposal: Omit<ShadowProposal, 'status'>): ProposalStatus {
  const { candidate, validation, verification, notes, errors } = proposal;
  if (!candidate) return 'failed';
  if (validation && validation.blocking.length > 0) return 'rejected-by-rules';
  if (errors.length > 0 || !validation || !notes || !verification) return 'failed';
  const doubtful =
    validation.review.length > 0 ||
    verification.status === 'flagged' ||
    candidate.unfamiliar ||
    candidate.rationale.uncertainty.length > 0 ||
    candidate.rationale.recognition.length === 0 ||
    !notes.es.trim() ||
    !notes.en.trim();
  return doubtful ? 'needs-review' : 'proposed';
}

export function metricsOf(proposals: readonly ShadowProposal[], usage: ShadowMetrics['usage']) {
  const count = (status: ProposalStatus) => proposals.filter((p) => p.status === status).length;
  let unsupportedClaims = 0;
  for (const p of proposals) {
    const refs = new Set(p.factSheet?.facts.map((f) => f.id) ?? []);
    unsupportedClaims += (p.notes?.claims ?? []).filter(
      (c) => c.kind === 'fact' && (!c.factRef || !refs.has(c.factRef)),
    ).length;
    unsupportedClaims += (p.verification?.findings ?? []).filter(
      (f) => f.severity === 'block' && (f.kind === 'unsupported-fact' || f.kind === 'lyrics'),
    ).length;
  }
  const metrics: ShadowMetrics = {
    dates: proposals.length,
    proposed: count('proposed'),
    needsReview: count('needs-review'),
    rejectedByRules: count('rejected-by-rules'),
    failed: count('failed'),
    hardRuleViolations: proposals.filter(
      (p) => (p.validation?.blocking.length ?? 0) > 0 && p.status !== 'rejected-by-rules',
    ).length,
    blockedChoices: count('rejected-by-rules'),
    unsupportedClaims,
    redrafts: proposals.filter((p) => (p.notes?.attempts ?? 0) > 1).length,
    exploration: proposals.filter((p) => p.candidate?.exploration).length,
    unfamiliar: proposals.filter((p) => p.candidate?.unfamiliar).length,
    withEphemeris: proposals.filter((p) => p.candidate?.ephemerisId).length,
    usage,
  };
  return metrics;
}

async function scheduledOn(reader: EditorialReader, date: IsoDate) {
  const day = (await reader.get('DAY', date))?.data as Day | undefined;
  if (!day?.entryId) return undefined;
  const entry = (await reader.get('ENTRY', day.entryId))?.data as Entry | undefined;
  return entry ? { entryId: entry.id, workId: entry.workId } : undefined;
}

/** Una fecha: selección, notas y estado derivado. Lo comparten la corrida en sombra y el curador vivo. */
export async function proposeDate(
  deps: Pick<ShadowDependencies, 'reader' | 'selector' | 'notes'>,
  env: StageEnv,
  date: IsoDate,
  earlier: readonly ShadowProposal[],
  runId: string,
): Promise<ShadowProposal> {
  const base: Omit<ShadowProposal, 'status'> = {
    runId,
    date,
    alternatives: [],
    errors: [],
    versions: env.versions,
  };
  const scheduled = await scheduledOn(deps.reader, date);
  if (scheduled) base.scheduled = scheduled;
  try {
    const selection = await deps.selector.select({ date, earlier }, env);
    base.alternatives = selection.alternatives;
    base.errors.push(...selection.errors);
    if (selection.candidate) base.candidate = selection.candidate;
    if (selection.factSheet) base.factSheet = selection.factSheet;
    if (selection.validation) base.validation = selection.validation;
  } catch (error) {
    base.errors.push(`selección: ${messageOf(error)}`);
  }
  const blocked = (base.validation?.blocking.length ?? 0) > 0;
  if (base.candidate && base.factSheet && !blocked && base.errors.length === 0) {
    try {
      const { notes, verification } = await deps.notes.draft(
        { date, candidate: base.candidate, factSheet: base.factSheet },
        env,
      );
      base.notes = notes;
      base.verification = verification;
    } catch (error) {
      base.errors.push(`notas: ${messageOf(error)}`);
    }
  }
  return { ...base, status: statusOf(base) };
}

export async function runShadow(
  deps: ShadowDependencies,
  request: ShadowRequest,
): Promise<ShadowOutcome> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  if (request.runId !== undefined && !RUN_ID_PATTERN.test(request.runId)) {
    throw new RangeError('El identificador de corrida solo admite letras, números, - y _');
  }
  // Las etapas nunca reciben el store ni el catálogo reales, aunque fuercen el tipo.
  const reader = readOnlyStore(deps.reader);
  const catalog = readOnlyCatalog(deps.catalog);
  const guide = request.guide ?? (await activeGuide(reader));
  if (!guide) {
    throw new GuideError('NOT_FOUND', 'no hay guía editorial activa: publicala o usá --guide-file');
  }
  const context = await buildCuratorContext(
    { reader, catalog, ephemerides: deps.ephemerides },
    { from: request.from, to: request.to, guide, now: now() },
  );
  const versions: CuratorVersions = {
    rules: RULES_VERSION,
    guide: guide.version,
    prompt: PROMPT_VERSION,
    model: deps.model.id,
  };
  const inputHash = hash({
    from: request.from,
    to: request.to,
    versions,
    guideHash: guide.hash,
    context: contextHashOf(context),
  });
  const runId = request.runId ?? `shadow-${request.from}-${inputHash.slice(0, 8)}`;

  const existing = await getShadowRun(reader, runId);
  if (existing) {
    if (existing.inputHash !== inputHash) {
      throw new ShadowRunConflictError(runId);
    }
    return {
      run: existing,
      proposals: await runProposals(reader, existing, context.targetDates),
      replayed: true,
      written: false,
      resumed: 0,
    };
  }

  const model = guardedModel(deps.model);
  const env: StageEnv = { model, context, versions, catalog, reader };
  const proposals: ShadowProposal[] = [];
  let resumed = 0;
  for (const date of context.targetDates) {
    // Corrida cortada a mitad: lo ya guardado con la misma entrada vale, sin volver al modelo.
    const stored = deps.writer ? await storedProposal(reader, date, runId, inputHash) : null;
    if (stored) {
      proposals.push(stored);
      resumed += 1;
      continue;
    }
    proposals.push(await proposeDate({ ...deps, reader }, env, date, proposals, runId));
  }

  const run: ShadowRun = {
    runId,
    inputHash,
    from: request.from,
    to: request.to,
    startedAt,
    finishedAt: now().toISOString(),
    trigger: 'command',
    versions,
    metrics: metricsOf(proposals, model.usage()),
    schemaVersion: SHADOW_SCHEMA_VERSION,
  };
  if (!deps.writer) return { run, proposals, replayed: false, written: false, resumed };
  const recorded = await recordShadowRun(reader, deps.writer, run, proposals);
  return {
    run: recorded.run,
    proposals: recorded.replayed
      ? await runProposals(reader, recorded.run, context.targetDates)
      : proposals,
    replayed: recorded.replayed,
    written: !recorded.replayed,
    resumed,
  };
}

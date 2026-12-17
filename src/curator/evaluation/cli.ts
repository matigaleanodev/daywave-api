/**
 * Órdenes de evaluación del curador: `review` (calificación de Mati sobre una propuesta, solo en
 * `SHADOW#REVIEW`) y `report` (métricas y criterios de un tramo, solo lectura).
 */
import type { CatalogRepository } from '../../catalog/repository.ts';
import type { EditorialStore } from '../../editorial/store.ts';
import type { IsoDate } from '../../shared/dates.ts';
import { createEditorialService } from '../../editorial/service.ts';
import { readOnlyCatalog, readOnlyStore } from '../read-only.ts';
import { ShadowWriter } from '../shadow-store.ts';
import { loadEvaluation } from './load.ts';
import { evaluateShadow } from './metrics.ts';
import { formatEvaluation } from './report.ts';
import {
  recordShadowReview,
  REVIEW_DECISIONS,
  reviewProblems,
  ShadowReviewError,
  type ReviewDecision,
  type ReviewInput,
} from './review.ts';

export const EVALUATION_USAGE = `  review <fecha> --run=R --decision=approve|reject|veto|postpone --reason=M [--surprise]
      [--fit=compatible|incompatible] [--taste=like|neutral|dislike] [--false-claim=T]...
      [--missed-rule=D-n]... [--rationale-score=1..5] [--notes-score=1..5]
      Calificación de Mati sobre una propuesta en sombra (no aprueba ni veta en la programación).
  report --from=F --to=F
      Métricas y criterios de activación del tramo; no activa nada.`;

export const EVALUATION_OPTIONS = {
  decision: { type: 'string' },
  surprise: { type: 'boolean', default: false },
  fit: { type: 'string' },
  taste: { type: 'string' },
  'false-claim': { type: 'string', multiple: true },
  'missed-rule': { type: 'string', multiple: true },
  'rationale-score': { type: 'string' },
  'notes-score': { type: 'string' },
} as const;

export interface EvaluationValues {
  run?: string;
  reason?: string;
  from?: string;
  to?: string;
  write: boolean;
  decision?: string;
  surprise: boolean;
  fit?: string;
  taste?: string;
  'false-claim'?: string[];
  'missed-rule'?: string[];
  'rationale-score'?: string;
  'notes-score'?: string;
}

export interface EvaluationCommandContext {
  store: EditorialStore;
  catalog: CatalogRepository;
  persist: () => Promise<void>;
  now?: () => Date;
  print: (data: unknown, text: string) => void;
  need: (value: string | undefined, what: string) => string;
  date: (value: string | undefined, what: string) => IsoDate;
}

/** Errores de uso que el CLI muestra sin traza. */
export class EvaluationUsageError extends Error {}

const score = (value: string | undefined) => (value === undefined ? undefined : Number(value));

export async function runEvaluationCommand(
  name: 'review' | 'report',
  first: string | undefined,
  values: EvaluationValues,
  ctx: EvaluationCommandContext,
): Promise<number> {
  if (name === 'report') {
    const from = ctx.date(values.from, '--from');
    const to = ctx.date(values.to, '--to');
    if (from > to) throw new EvaluationUsageError('--from debe ser anterior o igual a --to');
    // El servicio editorial va sobre fachadas de solo lectura: la revalidación no puede escribir.
    const service = createEditorialService({
      store: readOnlyStore(ctx.store),
      catalog: readOnlyCatalog(ctx.catalog),
      now: ctx.now ?? (() => new Date()),
    });
    const evaluation = evaluateShadow(
      await loadEvaluation(ctx.store, ctx.catalog, from, to, service.assessCandidate),
    );
    ctx.print(evaluation, formatEvaluation(evaluation).join('\n'));
    return 0;
  }

  const decision = ctx.need(values.decision, '--decision');
  if (!REVIEW_DECISIONS.includes(decision as ReviewDecision)) {
    throw new EvaluationUsageError(`--decision admite ${REVIEW_DECISIONS.join(', ')}`);
  }
  const input: ReviewInput = {
    date: ctx.date(first, 'la fecha'),
    runId: ctx.need(values.run, '--run'),
    actor: 'mati',
    decision: decision as ReviewDecision,
    reason: ctx.need(values.reason, '--reason'),
    ...(values.surprise && { surprise: true }),
    ...(values.fit && { fit: values.fit as ReviewInput['fit'] }),
    ...(values.taste && { taste: values.taste as ReviewInput['taste'] }),
    falseClaims: values['false-claim'] ?? [],
    missedRules: values['missed-rule'] ?? [],
    ...(values['rationale-score'] && { rationaleScore: score(values['rationale-score']) }),
    ...(values['notes-score'] && { notesScore: score(values['notes-score']) }),
  };
  const problems = reviewProblems(input);
  if (problems.length > 0) throw new EvaluationUsageError(problems.join('; '));
  if (!values.write) {
    ctx.print(
      input,
      `dry-run: se registraría la revisión ${input.decision} de ${input.date} (${input.runId})`,
    );
    return 0;
  }
  try {
    const review = await recordShadowReview(
      ctx.store,
      new ShadowWriter(ctx.store),
      input,
      ctx.now?.() ?? new Date(),
    );
    await ctx.persist();
    ctx.print(
      review,
      `revisión registrada en SHADOW: ${review.decision} ${review.date} (${review.runId})`,
    );
    return 0;
  } catch (error) {
    if (error instanceof ShadowReviewError) throw new EvaluationUsageError(error.message);
    throw error;
  }
}

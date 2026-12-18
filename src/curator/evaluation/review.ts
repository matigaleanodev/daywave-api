/**
 * Revisión de Mati sobre una propuesta del modo sombra. Es una calificación para la evaluación:
 * no aprueba, veta ni programa nada en el modelo editorial (para eso sigue la CLI `editorial`).
 * Se guarda en `SHADOW#REVIEW` con el mismo `ShadowWriter` del curador y nunca se pisa: revisar
 * de nuevo agrega otro ítem y cuenta el más reciente.
 */
import type { Actor } from '../../editorial/types.ts';
import { isIsoDate, type IsoDate } from '../../shared/dates.ts';
import type { EditorialReader } from '../guide.ts';
import {
  RUN_ID_PATTERN,
  SHADOW_PREFIX,
  shadowProposal,
  type ShadowWriter,
} from '../shadow-store.ts';
import { assertSpotifyFree } from '../spotify-guard.ts';

export const SHADOW_REVIEW_PARTITION = `${SHADOW_PREFIX}REVIEW`;
export const MAX_REVIEW_TEXT = 500;

/**
 * Decisión sobre la propuesta (política §5): solo `approve` cuenta como aprobación; `postpone` no
 * es negativa y queda fuera del porcentaje; `veto` registra la intención, no veta.
 */
export type ReviewDecision = 'approve' | 'reject' | 'veto' | 'postpone';
export const REVIEW_DECISIONS: readonly ReviewDecision[] = [
  'approve',
  'reject',
  'veto',
  'postpone',
];

/** Marcas independientes de la decisión (J-5): ninguna excluye ni infiere exclusiones (J-6). */
export interface ReviewMarks {
  /** «No se me habría ocurrido»: señal positiva opcional. */
  surprise?: boolean;
  /** Compatibilidad editorial, con independencia del gusto. */
  fit?: 'compatible' | 'incompatible';
  /** Preferencia personal de Mati: no decide la elegibilidad. */
  taste?: 'like' | 'neutral' | 'dislike';
}

export interface ShadowReview extends ReviewMarks {
  date: IsoDate;
  runId: string;
  at: string;
  actor: 'mati';
  principal?: string;
  decision: ReviewDecision;
  /** Afirmaciones de las notas que Mati confirmó falsas o inventadas (cuentan para D-7). */
  falseClaims: string[];
  /** Reglas duras que Mati encontró incumplidas y el motor no detectó (`D-3`, …). */
  missedRules: string[];
  /** Calidad de la justificación y de las notas, de 1 a 5 (opcionales). */
  rationaleScore?: number;
  notesScore?: number;
  reason: string;
}

export interface ReviewInput extends ReviewMarks {
  date: IsoDate;
  runId: string;
  actor: Actor;
  principal?: string;
  decision: ReviewDecision;
  falseClaims?: string[];
  missedRules?: string[];
  rationaleScore?: number;
  notesScore?: number;
  reason: string;
}

export class ShadowReviewError extends Error {
  readonly code: 'FORBIDDEN' | 'INVALID' | 'NOT_FOUND';

  constructor(code: ShadowReviewError['code'], message: string) {
    super(message);
    this.name = 'ShadowReviewError';
    this.code = code;
  }
}

const RULE_ID = /^D-(?:[1-9]|1[0-2])$/;
const trimmed = (values: readonly string[] | undefined) =>
  (values ?? []).map((v) => v.trim()).filter(Boolean);

export function reviewProblems(input: ReviewInput): string[] {
  const problems: string[] = [];
  if (!isIsoDate(input.date)) problems.push(`fecha inválida: ${input.date}`);
  if (!RUN_ID_PATTERN.test(input.runId)) problems.push(`corrida inválida: ${input.runId}`);
  if (!REVIEW_DECISIONS.includes(input.decision)) {
    problems.push(`decisión inválida: ${String(input.decision)}`);
  }
  if (!input.reason.trim()) problems.push('falta el motivo');
  const texts = [input.reason, ...trimmed(input.falseClaims)];
  if (texts.some((t) => t.length > MAX_REVIEW_TEXT)) {
    problems.push(`cada texto admite hasta ${MAX_REVIEW_TEXT} caracteres`);
  }
  for (const rule of trimmed(input.missedRules)) {
    if (!RULE_ID.test(rule)) problems.push(`regla dura desconocida: ${rule}`);
  }
  for (const [name, score] of [
    ['rationaleScore', input.rationaleScore],
    ['notesScore', input.notesScore],
  ] as const) {
    if (score !== undefined && !(Number.isInteger(score) && score >= 1 && score <= 5)) {
      problems.push(`${name} va de 1 a 5`);
    }
  }
  if (input.fit !== undefined && !['compatible', 'incompatible'].includes(input.fit)) {
    problems.push(`fit inválido: ${String(input.fit)}`);
  }
  if (input.taste !== undefined && !['like', 'neutral', 'dislike'].includes(input.taste)) {
    problems.push(`taste inválido: ${String(input.taste)}`);
  }
  return problems;
}

/** Clave de orden: fecha primero, para leer un tramo con un rango. */
export const reviewKeyOf = (review: Pick<ShadowReview, 'date' | 'runId' | 'at'>) =>
  `${review.date}#${review.runId}#${review.at}`;

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * Registra la revisión. Solo Mati revisa (A-7: el curador nunca se califica ni aprueba solo) y
 * solo propuestas guardadas. No toca la programación ni el historial editorial.
 */
export async function recordShadowReview(
  reader: EditorialReader,
  writer: ShadowWriter,
  input: ReviewInput,
  now: Date,
): Promise<ShadowReview> {
  if (input.actor !== 'mati') {
    throw new ShadowReviewError('FORBIDDEN', 'only Mati reviews shadow proposals');
  }
  const problems = reviewProblems(input);
  if (problems.length > 0) throw new ShadowReviewError('INVALID', problems.join('; '));
  const proposal = await shadowProposal(reader, input.date, input.runId);
  if (!proposal) {
    throw new ShadowReviewError('NOT_FOUND', `no proposal for ${input.date} in run ${input.runId}`);
  }
  if (!proposal.candidate) {
    throw new ShadowReviewError('INVALID', 'the run has no candidate for that date');
  }
  const review: ShadowReview = plain({
    date: input.date,
    runId: input.runId,
    at: now.toISOString(),
    actor: 'mati',
    principal: input.principal,
    decision: input.decision,
    surprise: input.surprise,
    fit: input.fit,
    taste: input.taste,
    falseClaims: trimmed(input.falseClaims),
    missedRules: [...new Set(trimmed(input.missedRules))],
    rationaleScore: input.rationaleScore,
    notesScore: input.notesScore,
    reason: input.reason.trim(),
  });
  // Las revisiones pueden volver como precedentes al contexto del curador: nada de Spotify (D-6).
  try {
    assertSpotifyFree(review);
  } catch {
    throw new ShadowReviewError('INVALID', 'the review must not contain Spotify data');
  }
  await writer.transact([
    {
      type: 'put',
      item: { pk: SHADOW_REVIEW_PARTITION, date: reviewKeyOf(review), version: 1, data: review },
      expect: 'absent',
    },
  ]);
  return review;
}

/** Revisiones de un tramo de fechas, en orden. */
export async function listShadowReviews(
  reader: EditorialReader,
  range?: { from: IsoDate; to: IsoDate },
): Promise<ShadowReview[]> {
  const items = await reader.list(
    SHADOW_REVIEW_PARTITION,
    range && { from: range.from, to: `${range.to}#\uffff` },
  );
  return items.map((item) => item.data as ShadowReview);
}

/** La revisión vigente de cada propuesta: la más reciente de cada fecha y corrida. */
export function latestReviews(reviews: readonly ShadowReview[]): Map<string, ShadowReview> {
  const latest = new Map<string, ShadowReview>();
  for (const review of reviews) {
    const key = `${review.date}#${review.runId}`;
    const current = latest.get(key);
    if (!current || current.at < review.at) latest.set(key, review);
  }
  return latest;
}

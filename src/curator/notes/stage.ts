/**
 * Etapa de notas del curador: redacción ES/EN (`draft`), comprobación determinista, segunda
 * llamada de verificación con solo la nota y la ficha (`verify`), una única re-redacción ante
 * hallazgos y nivel de confianza. Lo que persiste queda marcado para Mati; nada se aprueba (A-7).
 */
import type { Confidence } from '../../catalog/types.ts';
import { ModelResponseError, type GuardedModel } from '../model.ts';
import type { NoteStage, NotesInput, StageEnv } from '../run.ts';
import {
  PROMPT_VERSION,
  type Claim,
  type DraftNotes,
  type FactSheet,
  type NoteFinding,
  type NoteVerification,
} from '../types.ts';
import { checkNotes, citedFacts, excerptOf, LANGUAGES, type Language } from './checks.ts';
import { isEphemerisFact } from './fact-sheet.ts';
import {
  DRAFT_INSTRUCTIONS,
  DRAFT_SCHEMA,
  draftInput,
  VERIFY_INSTRUCTIONS,
  VERIFY_SCHEMA,
  verifyInput,
} from './prompts.ts';

/** Redacciones como máximo: la original y una re-redacción (curador-editorial, paso 4). */
export const MAX_ATTEMPTS = 2;
const MAX_CLAIMS = 40;
const MAX_TEXT = 2_000;

interface Draft {
  es: string;
  en: string;
  claims: Claim[];
  confident: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isLanguage = (value: unknown): value is Language => value === 'es' || value === 'en';

function boundedString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new ModelResponseError(`${field} must be a string`);
  if (value.length > MAX_TEXT) throw new ModelResponseError(`${field} is too long`);
  return value.trim();
}

/** Valida la respuesta de `draft` contra su esquema; no corrige nada. */
export function parseDraft(output: unknown): Draft {
  if (!isRecord(output)) throw new ModelResponseError('draft must be an object');
  const { es, en, claims, confident } = output;
  if (typeof confident !== 'boolean') throw new ModelResponseError('confident must be a boolean');
  if (!Array.isArray(claims) || claims.length > MAX_CLAIMS) {
    throw new ModelResponseError('claims must be a bounded array');
  }
  return {
    es: boundedString(es, 'es'),
    en: boundedString(en, 'en'),
    confident,
    claims: claims.map((claim, index): Claim => {
      if (!isRecord(claim)) throw new ModelResponseError(`claims[${index}] must be an object`);
      const { language, text, kind, factRef } = claim;
      if (!isLanguage(language)) throw new ModelResponseError(`claims[${index}].language`);
      if (kind !== 'fact' && kind !== 'appreciation') {
        throw new ModelResponseError(`claims[${index}].kind`);
      }
      if (factRef !== null && factRef !== undefined && typeof factRef !== 'string') {
        throw new ModelResponseError(`claims[${index}].factRef`);
      }
      const ref = typeof factRef === 'string' && factRef.trim() ? factRef.trim() : undefined;
      return {
        language,
        text: boundedString(text, `claims[${index}].text`),
        kind,
        ...(ref !== undefined && { factRef: ref }),
      };
    }),
  };
}

const VERIFY_KIND: Record<string, NoteFinding['kind']> = {
  fact: 'unsupported-fact',
  intent: 'undocumented-intent',
  lyrics: 'lyrics',
  listening: 'listening-claim',
};

/** Valida la respuesta de `verify`. Todo lo que marca bloquea: lo decide Mati. */
export function parseVerification(output: unknown): NoteFinding[] {
  if (!isRecord(output) || !Array.isArray(output.unsupported)) {
    throw new ModelResponseError('verification must list unsupported claims');
  }
  if (output.unsupported.length > MAX_CLAIMS) {
    throw new ModelResponseError('verification lists too many claims');
  }
  return output.unsupported.map((item, index): NoteFinding => {
    if (!isRecord(item)) throw new ModelResponseError(`unsupported[${index}]`);
    const kind = typeof item.kind === 'string' ? VERIFY_KIND[item.kind] : undefined;
    if (!kind || !isLanguage(item.language)) {
      throw new ModelResponseError(`unsupported[${index}] kind or language`);
    }
    return {
      kind,
      language: item.language,
      excerpt: excerptOf(boundedString(item.excerpt, `unsupported[${index}].excerpt`)),
      severity: 'block',
    };
  });
}

async function requestDraft(model: GuardedModel, input: ReturnType<typeof draftInput>) {
  const reply = await model.complete({
    purpose: 'draft',
    promptVersion: PROMPT_VERSION,
    instructions: DRAFT_INSTRUCTIONS,
    input,
    schema: DRAFT_SCHEMA,
  });
  return parseDraft(reply.output);
}

async function requestVerification(model: GuardedModel, draft: Draft, sheet: FactSheet) {
  const reply = await model.complete({
    purpose: 'verify',
    promptVersion: PROMPT_VERSION,
    instructions: VERIFY_INSTRUCTIONS,
    input: verifyInput(draft, sheet),
    schema: VERIFY_SCHEMA,
  });
  return parseVerification(reply.output);
}

/** Hallazgos que justifican la única re-redacción: no se re-redacta por desconocimiento. */
const fixable = (findings: readonly NoteFinding[]) =>
  findings.some((f) => f.severity === 'block' && f.kind !== 'uncertain-appreciation');

const RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };
const lowest = (values: Confidence[]): Confidence =>
  values.reduce<Confidence>((min, v) => (RANK[v] < RANK[min] ? v : min), 'high');

/**
 * Confianza de la nota: baja si queda algo que bloquea; si no, la más baja entre los hechos
 * citados, y media si hay avisos (cifras sueltas, afirmaciones fuera del texto).
 */
export function noteConfidence(
  findings: readonly NoteFinding[],
  cited: { confidence: Confidence }[],
) {
  if (findings.some((f) => f.severity === 'block')) return 'low';
  const base = lowest(cited.map((f) => f.confidence));
  return findings.length > 0 ? lowest([base, 'medium']) : base;
}

async function evaluateDraft(
  draft: Draft,
  input: NotesInput,
  model: GuardedModel,
): Promise<NoteFinding[]> {
  const deterministic = checkNotes({ notes: draft, claims: draft.claims, sheet: input.factSheet });
  const uncertain: NoteFinding[] =
    !draft.confident || input.candidate.unfamiliar
      ? [{ kind: 'uncertain-appreciation', severity: 'block' }]
      : [];
  // Sin nota en un idioma no hay qué verificar en ese idioma; igual se verifica la otra.
  const auditable = LANGUAGES.some((l) => draft[l].length > 0);
  const audited = auditable ? await requestVerification(model, draft, input.factSheet) : [];
  return [...deterministic, ...uncertain, ...audited];
}

export interface NoteStageOptions {
  /** Para pruebas: tope de redacciones (por defecto, la original y una re-redacción). */
  maxAttempts?: number;
}

export function createNoteStage({ maxAttempts = MAX_ATTEMPTS }: NoteStageOptions = {}): NoteStage {
  return {
    async draft(input: NotesInput, env: StageEnv) {
      const base = {
        date: input.date,
        candidate: input.candidate,
        sheet: input.factSheet,
        context: env.context,
      };
      let draft = await requestDraft(env.model, draftInput(base));
      let findings = await evaluateDraft(draft, input, env.model);
      let attempts = 1;
      while (fixable(findings) && attempts < maxAttempts) {
        attempts += 1;
        draft = await requestDraft(
          env.model,
          draftInput({ ...base, previous: { es: draft.es, en: draft.en, findings } }),
        );
        findings = await evaluateDraft(draft, input, env.model);
      }
      const cited = citedFacts(draft.claims, input.factSheet);
      const dateBound = cited.some(isEphemerisFact) ? input.date : undefined;
      const notes: DraftNotes = {
        es: draft.es,
        en: draft.en,
        claims: draft.claims,
        attempts,
        ...(dateBound !== undefined && { dateBound }),
      };
      const blocked = findings.some((f) => f.severity === 'block');
      const verification: NoteVerification = {
        findings,
        status: blocked ? 'flagged' : 'verified',
        confidence: noteConfidence(findings, cited),
      };
      return { notes, verification };
    },
  };
}

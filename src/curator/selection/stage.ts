/**
 * Etapa de selección del curador (`Selector` de `runShadow`). Por corrida hace una sola llamada
 * `select` al modelo con el contexto acotado y la discografía ofrecida; después, fecha por fecha,
 * resuelve las candidatas contra el catálogo y elige con el motor de reglas sobre el plan
 * hipotético (programación vigente más las propuestas previas de la corrida). Todo corre sobre un
 * ensayo en memoria con base de solo lectura.
 */
import type { Resolver } from '../../catalog/resolve.ts';
import { loadSong } from '../../editorial/context.ts';
import type { Assigned } from '../../editorial/rules.ts';
import type { Evaluation, RuleResult } from '../../editorial/types.ts';
import type { IsoDate } from '../../shared/dates.ts';
import { contextHashOf, type CuratorContext } from '../context.ts';
import { ModelResponseError } from '../model.ts';
import { buildFactSheet, unknownFactRefs } from '../notes/fact-sheet.ts';
import type { SelectionInput, SelectionResult, Selector, StageEnv } from '../run.ts';
import type {
  CuratorCandidate,
  Fact,
  FactSheet,
  RecognitionSignal,
  ShadowProposal,
  ValidationOutcome,
} from '../types.ts';
import { catalogOptions } from './catalog-options.ts';
import { createRehearsal, type Rehearsal } from './rehearsal.ts';
import { selectDate, shadowEntryId } from './select.ts';
import {
  parseSelection,
  SELECT_INSTRUCTIONS,
  SELECT_PROMPT_VERSION,
  SELECT_SCHEMA,
  selectInput,
} from './select-call.ts';
import type { CatalogSignal, Choice, DateSelection, ModelPick, Resolution } from './types.ts';

export const DEFAULT_CATALOG_LIMIT = 60;
export const VALIDATION_VIA =
  'assessCandidate: motor de reglas sobre la programación vigente y las propuestas previas de la corrida';

export interface SelectorOptions {
  /** Resolvedor de fuentes permitidas para lo que no está en el catálogo; ausente, solo catálogo. */
  resolve?: Resolver;
  now?: () => Date;
  catalogLimit?: number;
}

interface RunState {
  rehearsal: Rehearsal;
  picks: Map<IsoDate, ModelPick[]>;
  offered: Set<string>;
  precedents: Set<string>;
  /** Elección de la corrida por fecha, con los datos que usa el motor. */
  plan: Map<IsoDate, Assigned>;
  /** Resoluciones de la corrida: una candidata resuelta en el ensayo no vuelve a las fuentes. */
  resolved: Map<string, Resolution>;
}

const ruleOf = ({ rule, code, message }: RuleResult) => ({ rule, code, message });

export function validationOf(evaluation: Evaluation, review: string[] = []): ValidationOutcome {
  return {
    rulesVersion: evaluation.rulesVersion,
    blocking: evaluation.blocking.map(ruleOf),
    review: [
      ...review.map((message) => ({
        rule: message.match(/^(D-\d+)/)?.[1] ?? 'curator',
        code: 'curator-review',
        message,
      })),
      ...evaluation.review.map(ruleOf),
    ],
    warnings: evaluation.warnings.map(ruleOf),
    via: VALIDATION_VIA,
  };
}

const SIGNAL_REFS: Record<CatalogSignal['signal'], RecognitionSignal> = {
  weightInArtist: { kind: 'artist-rank', factRef: 'recognition.artistRank' },
  documented: { kind: 'wikidata', factRef: 'recognition.wikidata' },
  editorial: { kind: 'precedent', factRef: 'precedent' },
};

/** Las decisiones de Mati que aprobaron una obra son su señal editorial (precedente). */
const precedentsOf = (context: CuratorContext) =>
  new Set(
    context.decisions.flatMap((d) => (d.action === 'approved' && d.workId ? [d.workId] : [])),
  );

export function createSelector(options: SelectorOptions = {}): Selector {
  const runs = new WeakMap<CuratorContext, Promise<RunState>>();

  async function start(env: StageEnv): Promise<RunState> {
    const seed = contextHashOf(env.context);
    const rehearsal = createRehearsal(
      { reader: env.reader, catalog: env.catalog },
      { runId: `shadow${seed.slice(0, 12)}`, ...(options.now && { now: options.now }) },
    );
    const nearby = new Set([...env.context.past, ...env.context.future].map((s) => s.workId));
    const offered = catalogOptions(await rehearsal.catalog.listWorks(), {
      seed,
      limit: options.catalogLimit ?? DEFAULT_CATALOG_LIMIT,
      exclude: nearby,
    });
    const reply = await env.model.complete({
      purpose: 'select',
      promptVersion: SELECT_PROMPT_VERSION,
      instructions: SELECT_INSTRUCTIONS,
      input: selectInput({
        context: env.context,
        dates: env.context.targetDates,
        catalog: offered,
      }),
      schema: SELECT_SCHEMA,
    });
    const parsed = parseSelection(reply.output, env.context.targetDates);
    if (parsed.every((d) => d.picks.length === 0)) {
      throw new ModelResponseError('la selección no trae candidatas válidas');
    }
    return {
      rehearsal,
      picks: new Map(parsed.map((d) => [d.date, d.picks])),
      offered: new Set(offered.map((o) => o.workId)),
      precedents: precedentsOf(env.context),
      plan: new Map(),
      resolved: new Map(),
    };
  }

  return {
    async select(input: SelectionInput, env: StageEnv): Promise<SelectionResult> {
      let state = runs.get(env.context);
      if (!state) {
        state = start(env);
        runs.set(env.context, state);
      }
      const run = await state;
      // Solo cuentan las propuestas previas que el curador sostiene (no las frenadas ni fallidas).
      // Las de una corrida cortada que se retoma no pasaron por esta etapa: se recalculan.
      const plan: Assigned[] = [];
      for (const p of input.earlier) {
        if (p.status !== 'proposed' && p.status !== 'needs-review') continue;
        const assigned = run.plan.get(p.date) ?? (await resumedPick(run, p));
        if (assigned) plan.push(assigned);
      }
      const selection = await selectDate(
        input.date,
        run.picks.get(input.date) ?? [],
        {
          assess: run.rehearsal.service.assessCandidate,
          catalog: run.rehearsal.catalog,
          offered: run.offered,
          precedents: run.precedents,
          ...(options.resolve && { resolve: options.resolve }),
          ...(options.now && { now: options.now }),
        },
        plan,
        run.resolved,
      );
      const result = await resultOf(selection, env, run);
      if (selection.chosen) {
        run.plan.set(input.date, {
          ...selection.chosen.assessment.candidate,
          date: input.date,
          entryId: shadowEntryId(input.date),
        });
      }
      return result;
    },
  };
}

/** Una propuesta retomada de una corrida cortada, como parte del plan hipotético. */
async function resumedPick(run: RunState, proposal: ShadowProposal): Promise<Assigned | undefined> {
  const workId = proposal.candidate?.workId;
  if (!workId) return undefined;
  try {
    const { candidate } = await run.rehearsal.service.assessCandidate(proposal.date, {
      workId,
      ...(proposal.candidate?.recordingId && { recordingId: proposal.candidate.recordingId }),
    });
    const assigned: Assigned = {
      ...candidate,
      date: proposal.date,
      entryId: shadowEntryId(proposal.date),
    };
    run.plan.set(proposal.date, assigned);
    return assigned;
  } catch {
    // Obra que solo existía en el ensayo de la corrida cortada: no se puede reconstruir.
    return undefined;
  }
}

const alternativesOf = (selection: DateSelection) =>
  selection.alternatives.map(({ title, artist, reason }) => ({ title, artist, reason }));

async function sheetOf(
  run: RunState,
  env: StageEnv,
  date: IsoDate,
  workId: string,
  recordingId: string,
  precedent: boolean,
): Promise<FactSheet | undefined> {
  const work = await run.rehearsal.catalog.getWork(workId);
  const song = work && (await loadSong(run.rehearsal.catalog, work, recordingId));
  if (!song) return undefined;
  const sheet = buildFactSheet(song, date, env.context.ephemerides);
  if (precedent) {
    const fact: Fact = {
      id: 'precedent',
      field: 'precedent',
      value: 'aprobada antes por Mati',
      source: 'editorial',
      confidence: 'high',
    };
    sheet.facts.push(fact);
  }
  return sheet;
}

async function resultOf(
  selection: DateSelection,
  env: StageEnv,
  run: RunState,
): Promise<SelectionResult> {
  const alternatives = alternativesOf(selection);
  if (selection.chosen) {
    const chosen = selection.chosen;
    const precedent = chosen.rationale.recognition.signals.some((s) => s.signal === 'editorial');
    const sheet = await sheetOf(
      run,
      env,
      selection.date,
      chosen.workId,
      chosen.recordingId,
      precedent,
    );
    const candidate = candidateOf(chosen, env, sheet);
    return {
      candidate,
      ...(sheet && { factSheet: sheet }),
      validation: validationOf(
        chosen.assessment.evaluation,
        chosen.dateReview ? [chosen.dateReview] : [],
      ),
      alternatives,
      errors: sheet ? [] : [`sin ficha de hechos para ${chosen.workId}`],
    };
  }
  if (selection.blocked) {
    // El curador frenó su propia candidata: se registra como `rejected-by-rules`, no como fallo.
    const { pick, workId, assessment } = selection.blocked;
    return {
      candidate: {
        origin: run.offered.has(workId) ? 'catalog' : 'model',
        title: pick.title,
        artist: pick.artist,
        workId,
        recordingId: assessment.recordingId,
        exploration: pick.exploration,
        rationale: {
          artistic: pick.artistic,
          recognition: [],
          facts: [],
          uncertainty: pick.uncertainty,
          versions: env.versions,
        },
        unfamiliar: !pick.knowsSong,
      },
      validation: validationOf(assessment.evaluation),
      alternatives,
      errors: [],
    };
  }
  return { alternatives, errors: [selection.reason ?? 'sin candidata'] };
}

function candidateOf(
  chosen: Choice,
  env: StageEnv,
  sheet: FactSheet | undefined,
): CuratorCandidate {
  const signals = chosen.rationale.recognition.signals.map((s) => SIGNAL_REFS[s.signal]);
  // Solo señales que la ficha puede respaldar (lo de confianza baja no entra en la ficha).
  const missing = new Set(
    sheet
      ? unknownFactRefs(
          sheet,
          signals.map((s) => s.factRef),
        )
      : [],
  );
  const recognition = sheet ? signals.filter((s) => !missing.has(s.factRef)) : [];
  const uncertainty = [...chosen.rationale.uncertainty];
  if (!chosen.rationale.knowsSong && uncertainty.length === 0) {
    uncertainty.push('el modelo no conoce bien la canción');
  }
  return {
    origin: chosen.origin,
    title: chosen.title,
    artist: chosen.artist,
    workId: chosen.workId,
    recordingId: chosen.recordingId,
    exploration: chosen.rationale.exploration,
    ...(chosen.ephemerisId && { ephemerisId: chosen.ephemerisId }),
    rationale: {
      artistic: chosen.rationale.artistic,
      recognition,
      facts: recognition.map((s) => s.factRef),
      uncertainty: [...uncertainty, ...chosen.needsReview.filter((r) => !uncertainty.includes(r))],
      versions: env.versions,
    },
    unfamiliar: !chosen.rationale.knowsSong,
  };
}

/**
 * Elección por fecha sobre un plan hipotético: la programación vigente más las elecciones previas
 * de la misma corrida. La elegibilidad la decide el motor de reglas existente (vía
 * `assessCandidate`), nunca una copia. El orden es el del modelo, con dos ajustes que no pesan
 * popularidad: primero la efeméride reservada o verificada de la fecha, y las preferencias
 * (F-1, F-2, F-3), la revisión pendiente o el desconocimiento solo bajan el orden y dejan aviso.
 * Fijadas, visibles y protegidas no se tocan (D-4, D-8, D-11): solo se comparan.
 */
import type { Resolver } from '../../catalog/resolve.ts';
import type { IdFactory } from '../../catalog/ids.ts';
import type { Work } from '../../catalog/types.ts';
import type { OverlayCatalog } from '../../editorial/overlay.ts';
import type { Assigned } from '../../editorial/rules.ts';
import type { CandidateAssessment } from '../../editorial/service.ts';
import type { EditorialException } from '../../editorial/types.ts';
import type { IsoDate } from '../../shared/dates.ts';
import { recognitionOf } from './recognition.ts';
import { resolvePick } from './resolve.ts';
import type {
  Choice,
  DatePicks,
  DateSelection,
  Discarded,
  ModelPick,
  Resolution,
} from './types.ts';

/** La obra solo existe en el ensayo: el curador autónomo la da de alta antes de proponerla. */
export const RESOLVED_IN_REHEARSAL =
  'obra resuelta en el ensayo: falta darla de alta en el catálogo';

export type AssessCandidate = (
  date: IsoDate,
  song: { workId: string; recordingId?: string },
  options?: {
    exception?: EditorialException;
    ephemerisId?: string;
    hypothetical?: readonly Assigned[];
  },
) => Promise<CandidateAssessment>;

export interface SelectDeps {
  /** `assessCandidate` del servicio editorial montado sobre el ensayo. */
  assess: AssessCandidate;
  catalog: OverlayCatalog;
  resolve?: Resolver;
  /** Obras con precedente de Mati (señal editorial de reconocimiento). */
  precedents?: ReadonlySet<string>;
  /** Obras ofrecidas desde la discografía del catálogo: marcan el origen `catalog`. */
  offered?: ReadonlySet<string>;
  now?: () => Date;
  newId?: IdFactory;
}

interface Viable {
  pick: ModelPick;
  index: number;
  work: Work;
  resolution: 'catalog' | 'resolved';
  assessment: CandidateAssessment;
  ephemerisNotes: string[];
  supportedEphemeris: boolean;
}

const messages = (results: { rule: string; message: string }[]) =>
  results.map((r) => `${r.rule}: ${r.message}`);

const exceptionOf = (pick: ModelPick): EditorialException | undefined =>
  pick.exception === 'E-1' && pick.ephemerisId
    ? {
        kind: 'E-1',
        reason: 'efeméride P1 verificada',
        evidence: '',
        ephemerisId: pick.ephemerisId,
      }
    : undefined;

/**
 * Fijadas, visibles y protegidas no se cambian (D-4, D-8, D-11). En sombra la propuesta igual
 * sirve para comparar con lo de Mati, pero queda marcada para revisión y nunca reemplaza nada.
 */
function dateReviewOf(status: CandidateAssessment['dateStatus']) {
  if (status.visible) return 'D-8: la fecha ya es visible; la propuesta es solo comparación';
  if (status.pinned) return 'D-4: fecha fijada por Mati; la propuesta es solo comparación';
  if (status.protected)
    return 'D-11: fecha protegida por el cierre semanal; la propuesta es solo comparación';
  return undefined;
}

export function shadowEntryId(date: IsoDate) {
  return `shadow:${date}`;
}

export async function selectDates(
  dates: readonly DatePicks[],
  deps: SelectDeps,
  { hypothetical = [] }: { hypothetical?: readonly Assigned[] } = {},
): Promise<DateSelection[]> {
  const plan: Assigned[] = [...hypothetical];
  const resolved = new Map<string, Resolution>();
  const out: DateSelection[] = [];
  for (const { date, picks } of [...dates].sort((a, b) => a.date.localeCompare(b.date))) {
    const selection = await selectDate(date, picks, deps, plan, resolved);
    out.push(selection);
    if (selection.chosen) {
      const index = plan.findIndex((p) => p.date === date);
      if (index >= 0) plan.splice(index, 1);
      plan.push({ ...selection.chosen.assessment.candidate, date, entryId: shadowEntryId(date) });
    }
  }
  return out;
}

export async function selectDate(
  date: IsoDate,
  picks: readonly ModelPick[],
  deps: SelectDeps,
  plan: readonly Assigned[],
  cache: Map<string, Resolution>,
): Promise<DateSelection> {
  if (picks.length === 0)
    return { date, status: 'empty', reason: 'el modelo no propuso candidatas', alternatives: [] };
  const discarded: Discarded[] = [];
  const viable: Viable[] = [];
  let blocked: DateSelection['blocked'];
  let dateReview: string | undefined;
  const originOf = (workId?: string) =>
    workId && deps.offered?.has(workId) ? ('catalog' as const) : ('model' as const);

  for (const [index, pick] of picks.entries()) {
    const key = `${pick.workId ?? ''}|${pick.title}|${pick.artist}`;
    const resolution = cache.get(key) ?? (await resolvePick(pick, deps));
    cache.set(key, resolution);
    const base = { title: pick.title, artist: pick.artist, origin: originOf(pick.workId) };
    if (resolution.status === 'unresolved') {
      discarded.push({ ...base, reason: `sin identidad: ${resolution.reason}` });
      continue;
    }
    const work = (await deps.catalog.getWork(resolution.workId)) as Work;
    const exception = exceptionOf(pick);
    const assessment = await deps.assess(
      date,
      { workId: work.id },
      {
        ...(exception && { exception }),
        ...(!exception && pick.ephemerisId && { ephemerisId: pick.ephemerisId }),
        hypothetical: plan,
      },
    );
    const status = assessment.dateStatus;
    dateReview ??= dateReviewOf(status);
    const entry = { ...base, workId: work.id, origin: originOf(work.id) };
    if (assessment.evaluation.blocking.length > 0) {
      discarded.push({ ...entry, reason: messages(assessment.evaluation.blocking).join('; ') });
      blocked ??= { pick, workId: work.id, assessment };
      continue;
    }
    const supportedEphemeris =
      pick.ephemerisId !== undefined &&
      assessment.ephemerisProblems.length === 0 &&
      (exception !== undefined || status.reservedFor.includes(pick.ephemerisId));
    viable.push({
      pick,
      index,
      work,
      resolution: resolution.status,
      assessment,
      supportedEphemeris,
      ephemerisNotes: assessment.ephemerisProblems.map((p) => `efeméride sin respaldo: ${p}`),
    });
  }

  if (viable.length === 0) {
    return {
      date,
      status: blocked ? 'blocked' : 'empty',
      reason: blocked
        ? 'ninguna candidata pasa las reglas duras'
        : 'ninguna candidata tiene identidad en el catálogo',
      ...(blocked && { blocked }),
      alternatives: discarded,
    };
  }
  const rank = (v: Viable) => [
    v.supportedEphemeris ? 0 : 1,
    v.assessment.evaluation.review.length > 0 ? 1 : 0,
    v.pick.knowsSong ? 0 : 1,
    v.assessment.evaluation.warnings.length > 0 ? 1 : 0,
    v.index,
  ];
  const ordered = [...viable].sort((a, b) => {
    const [ra, rb] = [rank(a), rank(b)];
    for (let i = 0; i < ra.length; i += 1) {
      const diff = (ra[i] as number) - (rb[i] as number);
      if (diff !== 0) return diff;
    }
    return 0;
  });
  const [best, ...rest] = ordered as [Viable, ...Viable[]];
  for (const other of rest) {
    discarded.push({
      title: other.pick.title,
      artist: other.pick.artist,
      workId: other.work.id,
      origin: originOf(other.work.id),
      reason: laterReason(other, best),
    });
  }
  const chosen = choiceOf(best, deps, originOf(best.work.id));
  if (dateReview) chosen.dateReview = dateReview;
  const review =
    dateReview !== undefined ||
    chosen.needsReview.length > 0 ||
    chosen.assessment.evaluation.review.length > 0;
  return {
    date,
    status: review ? 'review' : 'selected',
    chosen,
    alternatives: discarded,
  };
}

function laterReason(other: Viable, best: Viable) {
  if (best.supportedEphemeris && !other.supportedEphemeris)
    return 'la elegida tiene efeméride de la fecha';
  if (other.assessment.evaluation.review.length > 0) {
    return `necesita revisión: ${messages(other.assessment.evaluation.review).join('; ')}`;
  }
  if (!other.pick.knowsSong && best.pick.knowsSong) return 'el modelo no la conoce bien';
  if (other.assessment.evaluation.warnings.length > 0) {
    return `preferencias: ${messages(other.assessment.evaluation.warnings).join('; ')}`;
  }
  return 'el modelo la ubicó después';
}

function choiceOf(best: Viable, deps: SelectDeps, origin: Choice['origin']): Choice {
  const { pick, work, assessment } = best;
  const recognition = recognitionOf(work, deps.precedents ? { precedents: deps.precedents } : {});
  const needsReview: string[] = [];
  if (!pick.knowsSong)
    needsReview.push('valoración incierta: el modelo no conoce bien la canción (A-6)');
  if (best.resolution === 'resolved') needsReview.push(RESOLVED_IN_REHEARSAL);
  const warnings = [...messages(assessment.evaluation.warnings), ...best.ephemerisNotes];
  if (recognition.level === 'insufficient' && !pick.exploration) {
    warnings.push('reconocimiento insuficiente: cuenta como exploración (F-7)');
  }
  return {
    workId: work.id,
    recordingId: assessment.recordingId,
    title: work.title.value,
    artist: work.credit.value,
    origin,
    resolution: best.resolution,
    rationale: {
      artistic: pick.artistic,
      recognition,
      uncertainty: pick.uncertainty,
      knowsSong: pick.knowsSong,
      exploration: pick.exploration || recognition.level === 'insufficient',
    },
    ...(best.supportedEphemeris && pick.ephemerisId && { ephemerisId: pick.ephemerisId }),
    ...(best.supportedEphemeris && pick.exception && { exception: pick.exception }),
    assessment,
    needsReview,
    warnings,
  };
}

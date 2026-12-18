/**
 * Evaluación del modo sombra sobre un tramo de fechas: suma las corridas, las propuestas y las
 * revisiones de Mati, y compara con lo que estaba programado. Es una función pura; leer los datos
 * es cosa de `load.ts`. No activa nada: informa si los criterios de la política (P-8) se cumplen
 * para que Mati decida, y la autorización siempre queda pendiente (A-1).
 */
import type { Work } from '../../catalog/types.ts';
import type { IsoDate } from '../../shared/dates.ts';
import { datesBetween } from '../context.ts';
import { assertSpotifyFree } from '../spotify-guard.ts';
import type { ModelUsage, ProposalStatus, ShadowProposal, ShadowRun } from '../types.ts';
import type { Revalidation } from './revalidate.ts';
import { latestReviews, type ReviewDecision, type ShadowReview } from './review.ts';

/** Criterios de activación de la política 1.3 (§8, P-8). Cambiarlos es cambiar la política. */
export const ACTIVATION_CRITERIA = {
  evaluatedDates: 30,
  hardRuleViolations: 0,
  inventedData: 0,
  approvalRate: 0.8,
} as const;

/** Exploración: referencia flexible de la política (F-7), solo para comparar. */
export const EXPLORATION_REFERENCE = 0.1;
/** Una dimensión se señala como concentrada por encima de esta proporción (J-4: sin cuotas). */
export const CONCENTRATION_SIGNAL = 0.5;
/** Racha de un mismo género que la política señala (F-5: más de 3 días seguidos). */
export const GENRE_STREAK_SIGNAL = 3;

export interface EvaluationInput {
  from: IsoDate;
  to: IsoDate;
  runs: readonly ShadowRun[];
  /** Todas las propuestas guardadas para las fechas del tramo, de cualquier corrida. */
  proposals: readonly ShadowProposal[];
  reviews: readonly ShadowReview[];
  /** Obras del catálogo citadas por las propuestas o por lo programado (solo lectura). */
  works: ReadonlyMap<string, Work>;
  /** Revalidación independiente con el motor; sin ella el informe la marca como no hecha. */
  revalidation?: readonly Revalidation[];
}

export interface Share {
  count: number;
  /** Proporción sobre la base indicada; `null` sin base. */
  share: number | null;
}

export interface Concentration {
  dimension: 'artist' | 'decade' | 'genre' | 'country';
  /** Valor más frecuente y su proporción; `null` si no hay datos de esa dimensión. */
  top: { value: string; count: number; share: number } | null;
  withData: number;
  concentrated: boolean;
}

export interface CriterionResult {
  required: number | string;
  actual: number | string | null;
  met: boolean;
}

export interface ShadowEvaluation {
  window: { from: IsoDate; to: IsoDate; dates: number };
  runs: {
    count: number;
    versions: string[];
    usage: ModelUsage;
    /** Corridas de ensayo (modelo guionado o guía sin publicar): no cuentan para la evaluación. */
    rehearsals: string[];
  };
  /** Propuesta evaluada por fecha: la revisada más reciente o, si no hay, la de la última corrida. */
  coverage: { withProposal: number; byStatus: Record<ProposalStatus, number> };
  reviews: {
    reviewedDates: number;
    decisions: Record<ReviewDecision, number>;
    /** `approve / (approve + reject + veto)`; `postpone` queda fuera (no es negativa). */
    approvalRate: number | null;
    surprise: number;
    incompatible: number;
    taste: { like: number; neutral: number; dislike: number };
    /** Intenciones de veto registradas en sombra: se aplican aparte con `editorial`, si Mati quiere. */
    vetoIntents: { date: IsoDate; workId?: string; title?: string }[];
    rationaleScore: number | null;
    notesScore: number | null;
  };
  hardRules: {
    /** Propuestas con un bloqueo del motor que no quedaron frenadas (debe ser 0 por construcción). */
    recorded: number;
    /** Reglas que Mati marcó incumplidas y el motor no detectó. */
    missedByEngine: number;
    /**
     * Elecciones del curador que el motor frenó (`rejected-by-rules`). No cuentan como violación,
     * porque no llegarían a la programación, pero muestran cuánto se apoya en la red de reglas.
     */
    blockedChoices: number;
    /** Propuestas que el motor bloquea hoy al revalidarlas; `null` si no se revalidó. */
    revalidated: number | null;
    /** Detalle de la revalidación: fecha, corrida y reglas. */
    revalidation: Revalidation[];
    total: number;
  };
  facts: {
    /** Afirmaciones de hecho sin `factRef` válido en notas que la verificación dio por buenas. */
    unsupportedInVerified: number;
    /** Afirmaciones que Mati confirmó falsas o inventadas. */
    confirmedFalse: number;
    /** Lo anterior sumado: el criterio «cero datos inventados». */
    invented: number;
    flaggedNotes: number;
    findings: Record<string, number>;
    redrafts: number;
    claimsPerNote: number | null;
  };
  selection: {
    origin: { model: number; catalog: number };
    exploration: Share;
    explorationReference: number;
    ephemeris: Share;
    unfamiliar: Share;
    /** Dependencia de la popularidad (F-8): puesto de la obra dentro del artista. */
    popularity: {
      withRank: number;
      topHit: Share;
      top3: Share;
      beyondTop25: Share;
    };
  };
  diversity: {
    concentrations: Concentration[];
    genreStreaks: { genre: string; dates: IsoDate[] }[];
  };
  notes: {
    repeatedOpenings: { opening: string; dates: IsoDate[] }[];
    maxSimilarity: number | null;
  };
  /** Comparación con lo aprobado: informativa, no se busca coincidir. */
  comparison: { scheduled: number; sameWork: number; sameArtist: number };
  /** Propuestas guardadas con algún dato de Spotify (D-6): debe ser 0. */
  spotifyLeaks: IsoDate[];
  criteria: {
    evaluatedDates: CriterionResult;
    hardRuleViolations: CriterionResult;
    inventedData: CriterionResult;
    approvalRate: CriterionResult;
    authorization: CriterionResult;
  };
  /** Los cuatro criterios medibles se cumplen; Mati puede evaluar la activación. Nunca activa. */
  readyForAuthorization: boolean;
}

const STATUSES: ProposalStatus[] = ['proposed', 'needs-review', 'rejected-by-rules', 'failed'];

const share = (count: number, base: number): Share => ({
  count,
  share: base > 0 ? count / base : null,
});

const average = (values: number[]) =>
  values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : null;

const words = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .match(/\p{L}+|\p{N}+/gu) ?? [];

const trigrams = (text: string) => {
  const w = words(text);
  const set = new Set<string>();
  for (let i = 0; i + 2 < w.length; i++) set.add(`${w[i]} ${w[i + 1]} ${w[i + 2]}`);
  return set;
};

const jaccard = (a: Set<string>, b: Set<string>) => {
  if (a.size === 0 || b.size === 0) return 0;
  let common = 0;
  for (const x of a) if (b.has(x)) common++;
  return common / (a.size + b.size - common);
};

/** Elige la propuesta que representa a cada fecha. */
/**
 * Un ensayo (respuestas guionadas o una guía sin publicar) no es el curador real: sus propuestas no
 * cuentan para el período de observación aunque estén guardadas en `SHADOW#`.
 */
export const isRehearsalRun = (run: Pick<ShadowRun, 'versions'>) =>
  run.versions.model.startsWith('scripted') || run.versions.guide.startsWith('draft-');

export function evaluatedProposals(
  input: EvaluationInput,
  reviews: Map<string, ShadowReview>,
): { proposal: ShadowProposal; review?: ShadowReview }[] {
  const startedAt = new Map(
    input.runs.filter((r) => !isRehearsalRun(r)).map((r) => [r.runId, r.startedAt]),
  );
  const byDate = new Map<IsoDate, ShadowProposal[]>();
  for (const p of input.proposals) {
    if (p.date < input.from || p.date > input.to) continue;
    // Una corrida sin registro de cierre está incompleta: no se evalúa.
    if (!startedAt.has(p.runId)) continue;
    byDate.set(p.date, [...(byDate.get(p.date) ?? []), p]);
  }
  const chosen: { proposal: ShadowProposal; review?: ShadowReview }[] = [];
  for (const [date, list] of [...byDate].sort(([a], [b]) => a.localeCompare(b))) {
    const ordered = [...list].sort((a, b) =>
      (startedAt.get(b.runId) ?? '').localeCompare(startedAt.get(a.runId) ?? ''),
    );
    const reviewed = ordered
      .map((p) => ({ proposal: p, review: reviews.get(`${date}#${p.runId}`) }))
      .filter((x) => x.review)
      .sort((a, b) => b.review!.at.localeCompare(a.review!.at));
    chosen.push(reviewed[0] ?? { proposal: ordered[0]! });
  }
  return chosen;
}

const decadeOf = (year: number | undefined) =>
  year === undefined ? undefined : `${Math.floor(year / 10) * 10}s`;

function songFacts(proposal: ShadowProposal, works: ReadonlyMap<string, Work>) {
  const work = proposal.candidate?.workId ? works.get(proposal.candidate.workId) : undefined;
  const recording = work?.recordings.find((r) => r.id === proposal.candidate?.recordingId);
  const genre = work?.genreSignals.find((g) => g.scope === 'specific')?.name;
  return {
    artistId: work?.artistIds[0],
    artist: proposal.candidate?.artist,
    decade: decadeOf(recording?.year?.value),
    genre,
    rank: work?.recognition.artistRank?.value,
  };
}

function concentration(
  dimension: Concentration['dimension'],
  values: (string | undefined)[],
): Concentration {
  const present = values.filter((v): v is string => v !== undefined);
  const counts = new Map<string, number>();
  for (const v of present) counts.set(v, (counts.get(v) ?? 0) + 1);
  const best = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  const top = best && { value: best[0], count: best[1], share: best[1] / present.length };
  return {
    dimension,
    top: top ?? null,
    withData: present.length,
    concentrated: !!top && present.length > 1 && top.share > CONCENTRATION_SIGNAL,
  };
}

function genreStreaks(rows: { date: IsoDate; genre?: string }[]) {
  const streaks: { genre: string; dates: IsoDate[] }[] = [];
  let current: { genre: string; dates: IsoDate[] } | null = null;
  for (const row of rows) {
    if (row.genre && current?.genre === row.genre) current.dates.push(row.date);
    else {
      if (current && current.dates.length > GENRE_STREAK_SIGNAL) streaks.push(current);
      current = row.genre ? { genre: row.genre, dates: [row.date] } : null;
    }
  }
  if (current && current.dates.length > GENRE_STREAK_SIGNAL) streaks.push(current);
  return streaks;
}

export function evaluateShadow(full: EvaluationInput): ShadowEvaluation {
  // Solo las corridas que tocan el tramo cuentan para uso y versiones.
  const touching = full.runs.filter((r) => r.from <= full.to && r.to >= full.from);
  const input = { ...full, runs: touching.filter((r) => !isRehearsalRun(r)) };
  const rehearsals = touching.filter(isRehearsalRun).map((r) => r.runId);
  const windowDates = datesBetween(input.from, input.to);
  const reviews = latestReviews(input.reviews);
  const chosen = evaluatedProposals(input, reviews);
  const proposals = chosen.map((c) => c.proposal);
  const reviewedOrChosen = new Set(proposals.map((p) => `${p.date}#${p.runId}`));
  const withCandidate = proposals.filter((p) => p.candidate);
  const reviewed = chosen.filter((c): c is { proposal: ShadowProposal; review: ShadowReview } =>
    Boolean(c.review),
  );

  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<
    ProposalStatus,
    number
  >;
  for (const p of proposals) byStatus[p.status]++;

  const decisions: Record<ReviewDecision, number> = { approve: 0, reject: 0, veto: 0, postpone: 0 };
  for (const { review } of reviewed) decisions[review.decision]++;
  const decided = decisions.approve + decisions.reject + decisions.veto;

  const recorded = proposals.filter(
    (p) => (p.validation?.blocking.length ?? 0) > 0 && p.status !== 'rejected-by-rules',
  ).length;
  const missedByEngine = reviewed.reduce((n, { review }) => n + review.missedRules.length, 0);

  let unsupportedInVerified = 0;
  let claims = 0;
  const findings: Record<string, number> = {};
  for (const p of proposals) {
    claims += p.notes?.claims.length ?? 0;
    for (const f of p.verification?.findings ?? []) findings[f.kind] = (findings[f.kind] ?? 0) + 1;
    if (p.verification?.status !== 'verified') continue;
    const refs = new Set(p.factSheet?.facts.map((f) => f.id) ?? []);
    unsupportedInVerified += (p.notes?.claims ?? []).filter(
      (c) => c.kind === 'fact' && (!c.factRef || !refs.has(c.factRef)),
    ).length;
  }
  const confirmedFalse = reviewed.reduce((n, { review }) => n + review.falseClaims.length, 0);
  const withNotes = proposals.filter((p) => p.notes);

  const songs = withCandidate.map((p) => ({ date: p.date, ...songFacts(p, input.works) }));
  const ranked = songs.filter((s) => s.rank !== undefined);

  const openings = new Map<string, IsoDate[]>();
  const grams: Set<string>[] = [];
  for (const p of withNotes) {
    const opening = words(p.notes!.es).slice(0, 4).join(' ');
    if (opening) openings.set(opening, [...(openings.get(opening) ?? []), p.date]);
    grams.push(trigrams(p.notes!.es));
  }
  let maxSimilarity: number | null = grams.length > 1 ? 0 : null;
  for (let i = 0; i < grams.length; i++) {
    for (let j = i + 1; j < grams.length; j++) {
      maxSimilarity = Math.max(maxSimilarity ?? 0, jaccard(grams[i]!, grams[j]!));
    }
  }

  const scheduled = withCandidate.filter((p) => p.scheduled);
  const sameWork = scheduled.filter((p) => p.scheduled!.workId === p.candidate!.workId).length;
  const sameArtist = scheduled.filter((p) => {
    const mine = p.candidate!.workId && input.works.get(p.candidate!.workId)?.artistIds[0];
    const theirs = input.works.get(p.scheduled!.workId)?.artistIds[0];
    return !!mine && mine === theirs;
  }).length;

  const spotifyLeaks: IsoDate[] = [];
  for (const p of proposals) {
    try {
      assertSpotifyFree(p);
    } catch {
      spotifyLeaks.push(p.date);
    }
  }

  const usage: ModelUsage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  for (const run of input.runs) {
    usage.calls += run.metrics.usage.calls;
    usage.inputTokens += run.metrics.usage.inputTokens;
    usage.outputTokens += run.metrics.usage.outputTokens;
  }
  const versions = [
    ...new Set(
      input.runs.map(
        (r) => `${r.versions.rules}·${r.versions.guide}·${r.versions.prompt}·${r.versions.model}`,
      ),
    ),
  ].sort();

  const approvalRate = decided > 0 ? decisions.approve / decided : null;
  const invented = unsupportedInVerified + confirmedFalse;
  const revalidation = (input.revalidation ?? []).filter((r) =>
    reviewedOrChosen.has(`${r.date}#${r.runId}`),
  );
  const revalidated = input.revalidation
    ? revalidation.filter((r) => r.outcome === 'blocked').length
    : null;
  const hardTotal = recorded + missedByEngine + (revalidated ?? 0);
  const criteria: ShadowEvaluation['criteria'] = {
    evaluatedDates: {
      required: ACTIVATION_CRITERIA.evaluatedDates,
      actual: reviewed.length,
      met: reviewed.length >= ACTIVATION_CRITERIA.evaluatedDates,
    },
    hardRuleViolations: {
      required: ACTIVATION_CRITERIA.hardRuleViolations,
      actual: hardTotal,
      met: hardTotal === 0,
    },
    inventedData: {
      required: ACTIVATION_CRITERIA.inventedData,
      actual: invented,
      met: invented === 0,
    },
    approvalRate: {
      required: ACTIVATION_CRITERIA.approvalRate,
      actual: approvalRate,
      met: approvalRate !== null && approvalRate >= ACTIVATION_CRITERIA.approvalRate,
    },
    // Ningún dato la cumple: es una decisión explícita de Mati fuera de este cálculo.
    authorization: { required: 'Mati', actual: null, met: false },
  };

  return {
    window: { from: input.from, to: input.to, dates: windowDates.length },
    runs: { count: input.runs.length, versions, usage, rehearsals },
    coverage: { withProposal: withCandidate.length, byStatus },
    reviews: {
      reviewedDates: reviewed.length,
      decisions,
      approvalRate,
      surprise: reviewed.filter((r) => r.review.surprise).length,
      incompatible: reviewed.filter((r) => r.review.fit === 'incompatible').length,
      taste: {
        like: reviewed.filter((r) => r.review.taste === 'like').length,
        neutral: reviewed.filter((r) => r.review.taste === 'neutral').length,
        dislike: reviewed.filter((r) => r.review.taste === 'dislike').length,
      },
      vetoIntents: reviewed
        .filter((r) => r.review.decision === 'veto')
        .map((r) => ({
          date: r.proposal.date,
          ...(r.proposal.candidate?.workId && { workId: r.proposal.candidate.workId }),
          ...(r.proposal.candidate && { title: r.proposal.candidate.title }),
        })),
      rationaleScore: average(
        reviewed.flatMap((r) => (r.review.rationaleScore ? [r.review.rationaleScore] : [])),
      ),
      notesScore: average(
        reviewed.flatMap((r) => (r.review.notesScore ? [r.review.notesScore] : [])),
      ),
    },
    hardRules: {
      recorded,
      missedByEngine,
      blockedChoices: proposals.filter((p) => p.status === 'rejected-by-rules').length,
      revalidated,
      revalidation,
      total: hardTotal,
    },
    facts: {
      unsupportedInVerified,
      confirmedFalse,
      invented,
      flaggedNotes: proposals.filter((p) => p.verification?.status === 'flagged').length,
      findings,
      redrafts: proposals.filter((p) => (p.notes?.attempts ?? 0) > 1).length,
      claimsPerNote: withNotes.length > 0 ? claims / withNotes.length : null,
    },
    selection: {
      origin: {
        model: withCandidate.filter((p) => p.candidate!.origin === 'model').length,
        catalog: withCandidate.filter((p) => p.candidate!.origin === 'catalog').length,
      },
      exploration: share(
        withCandidate.filter((p) => p.candidate!.exploration).length,
        withCandidate.length,
      ),
      explorationReference: EXPLORATION_REFERENCE,
      ephemeris: share(
        withCandidate.filter((p) => p.candidate!.ephemerisId).length,
        withCandidate.length,
      ),
      unfamiliar: share(
        withCandidate.filter((p) => p.candidate!.unfamiliar).length,
        withCandidate.length,
      ),
      popularity: {
        withRank: ranked.length,
        topHit: share(ranked.filter((s) => s.rank === 1).length, ranked.length),
        top3: share(ranked.filter((s) => s.rank! <= 3).length, ranked.length),
        beyondTop25: share(ranked.filter((s) => s.rank! > 25).length, ranked.length),
      },
    },
    diversity: {
      concentrations: [
        concentration(
          'artist',
          songs.map((s) => s.artistId ?? s.artist),
        ),
        concentration(
          'decade',
          songs.map((s) => s.decade),
        ),
        concentration(
          'genre',
          songs.map((s) => s.genre),
        ),
        // El catálogo no guarda país todavía: se informa sin dato.
        concentration(
          'country',
          songs.map(() => undefined),
        ),
      ],
      genreStreaks: genreStreaks(songs),
    },
    notes: {
      repeatedOpenings: [...openings]
        .filter(([, dates]) => dates.length > 1)
        .map(([opening, dates]) => ({ opening, dates })),
      maxSimilarity,
    },
    comparison: { scheduled: scheduled.length, sameWork, sameArtist },
    spotifyLeaks,
    criteria,
    readyForAuthorization:
      criteria.evaluatedDates.met &&
      criteria.hardRuleViolations.met &&
      criteria.inventedData.met &&
      criteria.approvalRate.met,
  };
}

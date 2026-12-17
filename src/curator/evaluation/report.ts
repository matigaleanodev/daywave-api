/** Informe legible de la evaluación en sombra. Solo formatea; no decide ni activa. */
import type { Concentration, CriterionResult, Share, ShadowEvaluation } from './metrics.ts';

const pct = (value: number | null) =>
  value === null ? 'sin dato' : `${Math.round(value * 100)} %`;
const shareText = ({ count, share }: Share) => `${count} (${pct(share)})`;
const mark = (c: CriterionResult) => (c.met ? 'cumple' : 'no cumple');
const value = (v: number | string | null) =>
  v === null ? 'sin dato' : typeof v === 'number' && v > 0 && v < 1 ? pct(v) : String(v);

const DIMENSIONS: Record<Concentration['dimension'], string> = {
  artist: 'artista',
  decade: 'década',
  genre: 'género',
  country: 'país',
};

export function formatEvaluation(e: ShadowEvaluation): string[] {
  const c = e.criteria;
  const lines = [
    `Evaluación en sombra ${e.window.from} → ${e.window.to} (${e.window.dates} fechas)`,
    `Corridas: ${e.runs.count} · versiones: ${e.runs.versions.join(', ') || 'ninguna'} · modelo: ${e.runs.usage.calls} llamadas, ${e.runs.usage.inputTokens} + ${e.runs.usage.outputTokens} tokens`,
    ...(e.runs.rehearsals.length > 0
      ? [
          `Corridas de ensayo excluidas (modelo guionado o guía sin publicar): ${e.runs.rehearsals.join(', ')}`,
        ]
      : []),
    `Propuestas: ${e.coverage.withProposal} · propuestas ${e.coverage.byStatus.proposed}, revisión ${e.coverage.byStatus['needs-review']}, frenadas por reglas ${e.coverage.byStatus['rejected-by-rules']}, fallidas ${e.coverage.byStatus.failed}`,
    '',
    'Criterios para pedir la activación (política §8)',
    `- Fechas revisadas por Mati: ${value(c.evaluatedDates.actual)} de ${c.evaluatedDates.required} · ${mark(c.evaluatedDates)}`,
    `- Violaciones de reglas duras: ${value(c.hardRuleViolations.actual)} (registradas ${e.hardRules.recorded}, marcadas por Mati ${e.hardRules.missedByEngine}, revalidación ${e.hardRules.revalidated ?? 'no hecha'}) · ${mark(c.hardRuleViolations)}`,
    ...e.hardRules.revalidation
      .filter((r) => r.outcome === 'blocked')
      .map((r) => `  ${r.date} (${r.runId}): el motor hoy bloquea por ${r.blocking.join(', ')}`),
    ...(e.hardRules.revalidation.some((r) => r.outcome === 'unresolved')
      ? [
          `  Sin revalidar (la obra no está en el catálogo): ${e.hardRules.revalidation
            .filter((r) => r.outcome === 'unresolved')
            .map((r) => r.date)
            .join(', ')}`,
        ]
      : []),
    `  Elecciones frenadas por las reglas: ${e.hardRules.blockedChoices} (no cuentan como violación)`,
    `- Datos inventados: ${value(c.inventedData.actual)} (sin respaldo en notas verificadas ${e.facts.unsupportedInVerified}, confirmados falsos ${e.facts.confirmedFalse}) · ${mark(c.inventedData)}`,
    `- Aprobación: ${pct(e.reviews.approvalRate)} (mínimo ${pct(Number(c.approvalRate.required))}) · ${mark(c.approvalRate)}`,
    `- Autorización explícita de Mati: pendiente. Este informe no activa nada.`,
    e.readyForAuthorization
      ? 'Los criterios medibles se cumplen: la activación queda a decisión de Mati.'
      : 'Los criterios medibles todavía no se cumplen.',
    '',
    `Revisiones: aprobar ${e.reviews.decisions.approve}, rechazar ${e.reviews.decisions.reject}, vetar ${e.reviews.decisions.veto}, posponer ${e.reviews.decisions.postpone} · sorpresa ${e.reviews.surprise} · incompatibles ${e.reviews.incompatible} · gusto ${e.reviews.taste.like}/${e.reviews.taste.neutral}/${e.reviews.taste.dislike}`,
    `Puntajes medios: justificación ${e.reviews.rationaleScore?.toFixed(1) ?? 'sin dato'} · notas ${e.reviews.notesScore?.toFixed(1) ?? 'sin dato'}`,
    `Notas: marcadas ${e.facts.flaggedNotes} · re-redactadas ${e.facts.redrafts} · afirmaciones por nota ${e.facts.claimsPerNote?.toFixed(1) ?? 'sin dato'} · hallazgos ${
      Object.entries(e.facts.findings)
        .map(([k, n]) => `${k} ${n}`)
        .join(', ') || 'ninguno'
    }`,
    `Origen: modelo ${e.selection.origin.model}, catálogo ${e.selection.origin.catalog} · exploración ${shareText(e.selection.exploration)} (referencia ${pct(e.selection.explorationReference)}) · efemérides ${shareText(e.selection.ephemeris)} · desconocidas ${shareText(e.selection.unfamiliar)}`,
    `Popularidad (puesto dentro del artista, ${e.selection.popularity.withRank} con dato): mayor éxito ${shareText(e.selection.popularity.topHit)} · top 3 ${shareText(e.selection.popularity.top3)} · fuera del top 25 ${shareText(e.selection.popularity.beyondTop25)}`,
    `Concentraciones: ${e.diversity.concentrations
      .map((k) =>
        k.top
          ? `${DIMENSIONS[k.dimension]} ${k.top.value} ${pct(k.top.share)}${k.concentrated ? ' (señalada)' : ''}`
          : `${DIMENSIONS[k.dimension]} sin dato`,
      )
      .join(' · ')}`,
    `Rachas de género (más de 3 días): ${e.diversity.genreStreaks.map((s) => `${s.genre} ${s.dates[0]}→${s.dates.at(-1)}`).join(', ') || 'ninguna'}`,
    `Variedad de notas: aperturas repetidas ${e.notes.repeatedOpenings.length} · similitud máxima ${pct(e.notes.maxSimilarity)}`,
    `Frente a lo programado (informativo): ${e.comparison.scheduled} fechas con programación, misma obra ${e.comparison.sameWork}, mismo artista ${e.comparison.sameArtist}`,
    `Datos de Spotify en propuestas guardadas: ${e.spotifyLeaks.length === 0 ? 'ninguno' : e.spotifyLeaks.join(', ')}`,
  ];
  if (e.reviews.vetoIntents.length > 0) {
    lines.push(
      `Vetos marcados en sombra (no se aplicaron; usar editorial si corresponde): ${e.reviews.vetoIntents.map((v) => `${v.date} ${v.title ?? v.workId ?? ''}`.trim()).join(', ')}`,
    );
  }
  return lines;
}

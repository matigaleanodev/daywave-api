/**
 * Revalidación independiente de la evaluación: vuelve a pasar cada propuesta elegida por el motor
 * de reglas (`assessCandidate` del servicio editorial), contra la programación de hoy y el resto de
 * las propuestas del tramo. No confía en lo que la corrida registró y no escribe nada.
 *
 * Un bloqueo acá puede venir de un cambio posterior en la programación (por ejemplo, Mati programó
 * esa canción en otra fecha). Por eso cada caso se lista con su fecha y su regla para que Mati lo
 * mire; para el criterio de activación cuenta como violación hasta que Mati decida otra cosa.
 */
import type { Assigned } from '../../editorial/rules.ts';
import type { CandidateAssessment } from '../../editorial/service.ts';
import type { EditorialException } from '../../editorial/types.ts';
import type { IsoDate } from '../../shared/dates.ts';
import type { ShadowProposal } from '../types.ts';

export type Assess = (
  date: IsoDate,
  song: { workId: string; recordingId?: string },
  options?: {
    exception?: EditorialException;
    ephemerisId?: string;
    hypothetical?: readonly Assigned[];
  },
) => Promise<CandidateAssessment>;

export interface Revalidation {
  date: IsoDate;
  runId: string;
  /** `unresolved`: la obra no está en el catálogo real (solo existió en el ensayo de la corrida). */
  outcome: 'clear' | 'blocked' | 'unresolved';
  /** Reglas duras que bloquean, por ejemplo `D-2`. */
  blocking: string[];
}

/** Solo se revalida lo que podría llegar a Mati como propuesta. */
const REVALIDATED = new Set<ShadowProposal['status']>(['proposed', 'needs-review']);

export const revalidates = (p: ShadowProposal) => REVALIDATED.has(p.status);

const songOf = (p: ShadowProposal) => ({
  workId: p.candidate!.workId!,
  ...(p.candidate?.recordingId && { recordingId: p.candidate.recordingId }),
});

export async function revalidate(
  picks: readonly ShadowProposal[],
  assess: Assess,
): Promise<Revalidation[]> {
  const targets = picks.filter((p) => revalidates(p) && p.candidate?.workId);
  const plan = new Map<IsoDate, Assigned>();
  const results: Revalidation[] = [];
  for (const p of targets) {
    try {
      const { candidate } = await assess(p.date, songOf(p));
      plan.set(p.date, { ...candidate, date: p.date, entryId: `revalidation:${p.date}` });
    } catch {
      results.push({ date: p.date, runId: p.runId, outcome: 'unresolved', blocking: [] });
    }
  }
  for (const p of targets) {
    if (!plan.has(p.date)) continue;
    const hypothetical = [...plan.values()].filter((a) => a.date !== p.date);
    const ephemerisId = p.candidate?.ephemerisId;
    let { evaluation } = await assess(p.date, songOf(p), {
      hypothetical,
      ...(ephemerisId && { ephemerisId }),
    });
    // E-1 solo vale si la efeméride registrada lo respalda: el servicio lo comprueba.
    if (evaluation.blocking.length > 0 && ephemerisId) {
      ({ evaluation } = await assess(p.date, songOf(p), {
        hypothetical,
        exception: { kind: 'E-1', reason: 'revalidación de la evaluación en sombra', ephemerisId },
      }));
    }
    const blocking = [...new Set(evaluation.blocking.map((r) => r.rule))];
    results.push({
      date: p.date,
      runId: p.runId,
      outcome: blocking.length > 0 ? 'blocked' : 'clear',
      blocking,
    });
  }
  return results.sort((a, b) => a.date.localeCompare(b.date));
}

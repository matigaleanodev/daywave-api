/**
 * Validación final de las propuestas (con notas) reutilizando los casos de uso del servicio
 * editorial sobre un ensayo en memoria: `propose` → aprobación ensayada → `assign` con reemplazo,
 * en orden de fecha. Es el mismo camino que recorre `load` en dry-run, así que choca con lo mismo
 * que chocaría una carga real (reglas duras, vetos, notas, fijadas, protección, efemérides).
 *
 * La aprobación ensayada existe solo en el `OverlayEditorialStore` y se descarta al terminar: no
 * aprueba nada ni escribe en la tabla. El curador nunca aprueba (A-7); el resultado dice si la
 * propuesta *podría* cargarse cuando Mati la apruebe.
 */
import { EditorialError } from '../../editorial/service.ts';
import type { EditorialException, Evaluation, Notes } from '../../editorial/types.ts';
import type { IsoDate } from '../../shared/dates.ts';
import type { Rehearsal } from './rehearsal.ts';

export interface ProposalToValidate {
  date: IsoDate;
  workId: string;
  recordingId?: string;
  notes: Notes;
  rationale?: string;
  ephemerisId?: string;
  exception?: EditorialException;
}

export type ValidationStatus = 'loadable' | 'review' | 'blocked';

export interface ProposalValidation {
  date: IsoDate;
  workId: string;
  status: ValidationStatus;
  /** Paso del caso de uso donde se detuvo. */
  step?: 'propose' | 'approve' | 'assign';
  code?: string;
  message?: string;
  /** Reglas que pedirían la decisión de Mati. */
  review: string[];
  warnings: string[];
  evaluation?: Evaluation;
}

/** Motivo que acompaña la aprobación ensayada: queda solo en memoria. */
export const REHEARSAL_REASON = 'ensayo del curador en sombra: no persiste';

export async function validateProposals(
  rehearsal: Rehearsal,
  proposals: readonly ProposalToValidate[],
): Promise<ProposalValidation[]> {
  const out: ProposalValidation[] = [];
  for (const proposal of [...proposals].sort((a, b) => a.date.localeCompare(b.date))) {
    out.push(await validateOne(rehearsal.service, proposal));
  }
  return out;
}

async function validateOne(
  service: Rehearsal['service'],
  proposal: ProposalToValidate,
): Promise<ProposalValidation> {
  const base = { date: proposal.date, workId: proposal.workId };
  let step: ProposalValidation['step'] = 'propose';
  const warnings: string[] = [];
  try {
    const proposed = await service.propose(
      {
        workId: proposal.workId,
        ...(proposal.recordingId && { recordingId: proposal.recordingId }),
        notes: proposal.notes,
        ...(proposal.rationale && { rationale: proposal.rationale }),
      },
      { actor: 'system' },
    );
    warnings.push(...proposed.warnings);
    step = 'approve';
    const approved = await service.approve(
      proposed.data.id,
      {},
      { actor: 'mati', reason: REHEARSAL_REASON },
    );
    warnings.push(...approved.warnings);
    step = 'assign';
    const assigned = await service.assign(
      proposal.date,
      proposed.data.id,
      {
        replace: true,
        ...(proposal.exception && { exception: proposal.exception }),
        ...(!proposal.exception && proposal.ephemerisId && { ephemerisId: proposal.ephemerisId }),
      },
      { actor: 'mati', reason: REHEARSAL_REASON },
    );
    warnings.push(...assigned.warnings);
    return {
      ...base,
      status: 'loadable',
      review: [],
      warnings,
      ...(assigned.evaluation && { evaluation: assigned.evaluation }),
    };
  } catch (error) {
    if (!(error instanceof EditorialError)) throw error;
    const evaluation = error.evaluation;
    return {
      ...base,
      status: error.code === 'REVIEW_REQUIRED' ? 'review' : 'blocked',
      step,
      code: error.code,
      message: error.message,
      review: evaluation?.review.map((r) => r.rule) ?? [],
      warnings,
      ...(evaluation && { evaluation }),
    };
  }
}

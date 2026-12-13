/**
 * Uso editorial de una efeméride registrada (sesión 08). Lecturas dentro de la unidad de trabajo
 * de la orden: quedan condicionadas por versión, así una decisión nunca se guarda sobre un
 * registro que cambió (verificación, rechazo o reverificación simultáneas).
 */
import { exceptionSupport, type Ephemeris, type ExceptionProblem } from '../ephemeris/model.ts';
import { stageGet } from '../ephemeris/repository.ts';
import type { IsoDate } from '../shared/dates.ts';
import type { UnitOfWork } from './unit-of-work.ts';

/** Lectura por id (sigue alias) condicionada por versión en la transacción de quien llama. */
export const readEphemeris = async (uow: UnitOfWork, id: string): Promise<Ephemeris | undefined> =>
  (await stageGet(uow, id))?.ephemeris;

const PROBLEMS: Record<ExceptionProblem, string> = {
  'not-verified': 'no está verificada',
  'no-occurrence': 'no ocurre en esa fecha',
  priority: 'no tiene la prioridad que la excepción exige',
  kind: 'su tipo no admite esta excepción',
  evidence: 'su evidencia no alcanza',
  unrelated: 'no se relaciona con la canción',
};

export const describeProblems = (problems: readonly ExceptionProblem[]) =>
  problems.map((p) => PROBLEMS[p]).join(', ');

/**
 * Por qué una efeméride no respalda una reserva de fecha. Una reserva es para una P1 verificada
 * que ocurre ese día (política 1.2 §5): los mismos requisitos que E-1 sin mirar la canción.
 */
export const reservationProblems = (eph: Ephemeris, date: IsoDate): ExceptionProblem[] =>
  exceptionSupport(eph, 'E-1', date).problems;

/** Lo que exige vincular una efeméride usada a una edición sin excepción. */
export const usageProblems = (
  eph: Ephemeris,
  date: IsoDate,
  song: { artistId: string; workId: string },
): ExceptionProblem[] =>
  exceptionSupport(eph, 'E-1', date, song).problems.filter(
    (p) => p === 'not-verified' || p === 'no-occurrence' || p === 'unrelated',
  );

const MAX_EVIDENCE = 600;

/** Evidencia de E-1/E-2 armada desde el registro: el cliente no la escribe. */
export function evidenceOf(eph: Ephemeris): string {
  const sources = eph.sources.map((s) => `${s.provider} ${s.reference}`).join('; ');
  const text = `${eph.id} verificada ${eph.verifiedAt ?? 'sin fecha'}: ${sources}`;
  return text.length > MAX_EVIDENCE ? `${text.slice(0, MAX_EVIDENCE - 1)}…` : text;
}

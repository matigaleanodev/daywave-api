/**
 * Concentraciones del bloque (J-4): se señalan para que Mati las vea, nunca se corrigen con cuotas.
 * El catálogo no guarda país del artista: se informa como «sin dato», no como ausencia.
 */
import type { Choice, Concentration, DateSelection } from './types.ts';

/** Exploración sobre el total (F-7): más del 10 % es un aviso, no un bloqueo. */
export const EXPLORATION_SHARE = 0.1;

export interface BlockReport {
  total: number;
  concentrations: Concentration[];
  /** Dimensiones sin dato en el catálogo. */
  unknown: Concentration['dimension'][];
  exploration: { count: number; share: number; overLimit: boolean };
}

const counts = (values: string[]) => {
  const map = new Map<string, number>();
  for (const value of values) map.set(value, (map.get(value) ?? 0) + 1);
  return [...map.entries()].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
};

const yearOf = (choice: Choice) => choice.assessment.candidate.year;

export function blockReport(
  selections: readonly DateSelection[],
  { decadeShare = 1 / 3, centuryShare = 0.75, minimum = 6 } = {},
): BlockReport {
  const chosen = selections.flatMap((s) => (s.chosen ? [s.chosen] : []));
  const total = chosen.length;
  const concentrations: Concentration[] = [];
  for (const [value, count] of counts(chosen.map((c) => c.artist))) {
    if (count >= 2) concentrations.push({ dimension: 'artist', value, count, total });
  }
  if (total >= minimum) {
    const years = chosen.map(yearOf).filter((y): y is number => y !== undefined);
    for (const [value, count] of counts(years.map((y) => `${Math.floor(y / 10) * 10}s`))) {
      if (count / total >= decadeShare)
        concentrations.push({ dimension: 'decade', value, count, total });
    }
    for (const [value, count] of counts(years.map((y) => `siglo ${y < 2001 ? 'XX' : 'XXI'}`))) {
      if (count / total >= centuryShare)
        concentrations.push({ dimension: 'century', value, count, total });
    }
  }
  const explored = chosen.filter((c) => c.rationale.exploration).length;
  const share = total === 0 ? 0 : explored / total;
  return {
    total,
    concentrations,
    unknown: ['country'],
    exploration: { count: explored, share, overLimit: share > EXPLORATION_SHARE },
  };
}

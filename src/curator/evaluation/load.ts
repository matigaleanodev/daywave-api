/** Lee, sin escribir nada, lo que necesita la evaluación de un tramo. */
import type { CatalogRepository } from '../../catalog/repository.ts';
import type { Work } from '../../catalog/types.ts';
import type { IsoDate } from '../../shared/dates.ts';
import type { EditorialReader } from '../guide.ts';
import { listShadowRuns, proposalsForDate } from '../shadow-store.ts';
import { datesBetween } from '../context.ts';
import { evaluatedProposals, type EvaluationInput } from './metrics.ts';
import { revalidate, type Assess } from './revalidate.ts';
import { latestReviews, listShadowReviews } from './review.ts';

export type CatalogReader = Pick<CatalogRepository, 'getWork'>;

/**
 * Sin `assess` no hay revalidación y el informe lo dice. Con él, cada propuesta elegida vuelve a
 * pasar por el motor de reglas, independiente de lo que registró la corrida.
 */
export async function loadEvaluation(
  reader: EditorialReader,
  catalog: CatalogReader,
  from: IsoDate,
  to: IsoDate,
  assess?: Assess,
): Promise<EvaluationInput> {
  const [runs, reviews, perDate] = await Promise.all([
    listShadowRuns(reader),
    listShadowReviews(reader, { from, to }),
    Promise.all(datesBetween(from, to).map((date) => proposalsForDate(reader, date))),
  ]);
  const proposals = perDate.flat();
  const ids = new Set<string>();
  for (const p of proposals) {
    if (p.candidate?.workId) ids.add(p.candidate.workId);
    if (p.scheduled?.workId) ids.add(p.scheduled.workId);
  }
  const works = new Map<string, Work>();
  for (const id of ids) {
    const work = await catalog.getWork(id);
    if (work) works.set(id, work);
  }
  const input: EvaluationInput = { from, to, runs, proposals, reviews, works };
  if (!assess) return input;
  const picks = evaluatedProposals(input, latestReviews(reviews)).map((c) => c.proposal);
  return { ...input, revalidation: await revalidate(picks, assess) };
}

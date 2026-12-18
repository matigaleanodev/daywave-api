/**
 * Discografía del catálogo ofrecida al modelo como candidatas: agrupada por artista, álbum y
 * época, barajada con la semilla de la corrida y repartida entre artistas. Nunca se ordena por
 * escuchas ni por puesto dentro del artista (J-2, J-3): el primero de la lista no gana por
 * posición, y lo regional no pierde por números absolutos.
 */
import { preferredRecording, type Work } from '../../catalog/types.ts';
import type { CatalogOption } from './types.ts';
import { seededRandom, shuffled } from './shuffle.ts';

export const eraOf = (year: number | undefined) =>
  year === undefined ? 'sin dato' : `${Math.floor(year / 10) * 10}s`;

export function optionOf(work: Work): CatalogOption {
  const recording = preferredRecording(work);
  const year = recording?.year?.value;
  const album = recording?.album?.value;
  return {
    workId: work.id,
    title: work.title.value,
    artist: work.credit.value,
    ...(album !== undefined && { album }),
    ...(year !== undefined && { year }),
    era: eraOf(year),
  };
}

/** Obras elegibles para ofrecer: sin fusionar y sin género excluido. El motor decide el resto. */
const offerable = (work: Work) => !work.mergedInto && work.genre.value !== 'rejected';

export function catalogOptions(
  works: readonly Work[],
  {
    seed,
    limit,
    exclude = new Set<string>(),
  }: { seed: string; limit: number; exclude?: ReadonlySet<string> },
): CatalogOption[] {
  const random = seededRandom(`catalog:${seed}`);
  // artista → (álbum, época) → obras. Una obra por grupo: distintas etapas, no el mismo disco.
  const byArtist = new Map<string, Map<string, Work[]>>();
  for (const work of works) {
    if (!offerable(work) || exclude.has(work.id)) continue;
    const option = optionOf(work);
    const artist = work.artistIds[0] ?? work.credit.value;
    const group = `${option.album ?? 'sin álbum'}|${option.era}`;
    const groups = byArtist.get(artist) ?? new Map<string, Work[]>();
    groups.set(group, [...(groups.get(group) ?? []), work]);
    byArtist.set(artist, groups);
  }
  // Cola por artista: sus grupos barajados, una obra al azar de cada uno.
  const queues = shuffled([...byArtist.keys()].sort(), random).map((artist) =>
    shuffled(
      [...(byArtist.get(artist)?.entries() ?? [])].sort(([a], [b]) => a.localeCompare(b)),
      random,
    ).map(
      ([, group]) =>
        shuffled(
          [...group].sort((a, b) => a.id.localeCompare(b.id)),
          random,
        )[0] as Work,
    ),
  );
  // Ronda entre artistas: un artista con mucha discografía no llena la lista.
  const out: CatalogOption[] = [];
  for (let round = 0; out.length < limit && queues.some((q) => q.length > round); round += 1) {
    for (const queue of queues) {
      const work = queue[round];
      if (work && out.length < limit) out.push(optionOf(work));
    }
  }
  return out;
}

/**
 * Reconocimiento con fuente, leído del catálogo. El modelo no aporta señales: su valoración va en
 * `rationale.artistic`. La ausencia de dato no resta (R-5).
 */
import { ARTIST_RANK_SIGNAL, recognitionLevel } from '../../catalog/recognition.ts';
import type { Work } from '../../catalog/types.ts';
import type { CatalogSignal, RecognitionSummary } from './types.ts';

export function recognitionOf(
  work: Work,
  { precedents = new Set<string>() }: { precedents?: ReadonlySet<string> } = {},
): RecognitionSummary {
  const signals: CatalogSignal[] = [];
  const { artistRank, wikidataItem } = work.recognition;
  if (artistRank && artistRank.value <= ARTIST_RANK_SIGNAL) {
    signals.push({
      signal: 'weightInArtist',
      source: artistRank.source,
      detail: `entre los ${ARTIST_RANK_SIGNAL} títulos con más peso del artista`,
    });
  }
  if (wikidataItem) {
    signals.push({
      signal: 'documented',
      source: wikidataItem.source,
      detail: `ítem propio en Wikidata (${wikidataItem.value})`,
    });
  }
  if (precedents.has(work.id)) {
    signals.push({ signal: 'editorial', source: 'editorial', detail: 'precedente de Mati' });
  }
  const known = Object.keys(work.recognition).length > 0 || signals.length > 0;
  if (!known) return { level: 'sin-dato', signals };
  return {
    level: recognitionLevel({
      weightInArtist: signals.some((s) => s.signal === 'weightInArtist'),
      documented: signals.some((s) => s.signal === 'documented'),
      editorial: signals.some((s) => s.signal === 'editorial'),
    }),
    signals,
  };
}

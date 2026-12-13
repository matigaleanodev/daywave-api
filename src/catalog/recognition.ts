export interface RecognitionSignals {
  /** Peso dentro del catálogo del artista (posición de la obra). */
  weightInArtist?: boolean;
  /** Recopilatorios, ediciones posteriores o versiones de otros. */
  permanence?: boolean;
  /** Ítem propio en Wikidata. */
  documented?: boolean;
  /** Referencia de un género o escena (criterio; no la deduce ninguna fuente). */
  genreReference?: boolean;
  /** Precedente o decisión de Mati. */
  editorial?: boolean;
}

export type RecognitionLevel = 'consolidated' | 'genre-reference' | 'insufficient';

/** Posición en el top del artista que cuenta como señal de peso. Propone, no ordena la selección. */
export const ARTIST_RANK_SIGNAL = 25;

/** Sin umbrales de reproducciones; la ausencia de dato no resta. */
export function recognitionLevel(signals: RecognitionSignals): RecognitionLevel {
  const independent = [
    signals.weightInArtist,
    signals.permanence,
    signals.documented,
    signals.editorial,
  ].filter(Boolean).length;
  if (signals.genreReference && (independent >= 1 || signals.editorial)) return 'genre-reference';
  return independent >= 2 ? 'consolidated' : 'insufficient';
}

import { normalizeText } from '../shared/text.ts';
import type { GenreClassification, GenreSignal } from './types.ts';

/** Categorías excluidas por la política: hip hop, rap, trap, reggaetón, cumbia y subgéneros. */
const EXCLUDED = /\b(?:hip hop|rap|trap|drill|reggaeton|dembow|cumbia|urbano latino)\b/;
/** Fusiones cuya base es un género admitido. */
const ADMITTED_FUSION = /\b(?:rap rock|rap metal|nu metal|trip hop|trap rock)\b/;
/** Géneros y familias que la política admite; cualquier otra etiqueta no decide. */
const ADMITTED =
  /\b(?:rock|metal|pop|britpop|indie|new wave|synthpop|synth pop|disco|electronic|electronica|house|techno|city pop|soul|funk|r and b|rnb|folk|singer songwriter|soundtrack|score|instrumental|classical|k pop|j pop|bossa nova|mpb|punk|grunge|ballad|blues|jazz|reggae|latin|trip hop|new romantic|psychedelic|progressive|alternative|ambient|dance)\b/;

export function genreOfTag(name: string): 'excluded' | 'admitted' | undefined {
  const tag = normalizeText(name);
  if (ADMITTED_FUSION.test(tag)) return 'admitted';
  if (EXCLUDED.test(tag)) return 'excluded';
  return ADMITTED.test(tag) ? 'admitted' : undefined;
}

/**
 * Clasifica por las señales específicas de la canción (el género del artista solo orienta):
 * todas excluidas, rechazo; todas admitidas, admitida; mezcla o ninguna, revisión.
 * Una decisión de Mati (corrección editorial) manda sobre esto.
 */
export function classifyGenre(signals: readonly GenreSignal[]): GenreClassification {
  const kinds = new Set(
    signals
      .filter((signal) => signal.scope === 'specific')
      .map((signal) => genreOfTag(signal.name))
      .filter((kind) => kind !== undefined),
  );
  if (kinds.size !== 1) return 'review';
  return kinds.has('excluded') ? 'rejected' : 'accepted';
}

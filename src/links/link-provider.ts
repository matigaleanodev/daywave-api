/**
 * Referencias de reproducción, separadas del catálogo canónico: solo ID, URL y veredicto. Nada de
 * lo que responde el proveedor se guarda ni llega a un modelo. La interfaz permite cambiar de
 * proveedor o pasar a re-resolver sin tocar el catálogo.
 */
export interface LinkQuery {
  title: string;
  artist: string;
  /** Otras escrituras del título o del artista (p. ej. en japonés y romanizado). */
  altTitles?: string[] | undefined;
  altArtists?: string[] | undefined;
  album?: string | undefined;
  isrcs: string[];
  durationMs?: number | undefined;
}

export type LinkVerdict = 'verified' | 'review' | 'not-found' | 'error';

/** Motivos genéricos: no llevan texto devuelto por el proveedor. */
export type LinkReason =
  | 'artist-mismatch'
  | 'title-mismatch'
  | 'other-version'
  | 'duration-mismatch'
  | 'duration-unknown'
  | 'not-playable'
  | 'no-results'
  | 'provider-error';

export interface LinkResult {
  verdict: LinkVerdict;
  trackId?: string;
  url?: string;
  method?: 'isrc' | 'search';
  reasons: LinkReason[];
  checkedAt: string;
}

export interface LinkProvider {
  resolve(query: LinkQuery): Promise<LinkResult>;
  /** Solo para confirmar si la cuenta entrega ISRC: cuántas pistas vistas lo traían. */
  isrcSupport(): { seen: number; withIsrc: number };
}

/**
 * Arte social de Daywave: una imagen propia por publicación en Instagram, Threads y Facebook.
 * Nunca usa la portada de Spotify (términos de Spotify y decisión editorial): se compone con la
 * identidad de la web (funda, vinilo, folio y filetes ámbar) en el tema claro. La funda lleva la
 * tapa del disco de Cover Art Archive si la hay, y si no, la de Daywave.
 */
import type { IsoDate } from '../../shared/dates.ts';

/**
 * Tapa del disco de la edición (Cover Art Archive, nunca Spotify). Sin tapa, la funda es la de
 * Daywave.
 */
export interface SocialCover {
  bytes: Uint8Array;
  contentType: 'image/jpeg' | 'image/png';
}

export interface SocialSong {
  title: string;
  artist: string;
  album: string;
  releaseYear: number;
}

/**
 * - `daily`: edición diaria, con folio si la fecha es de 2027.
 * - `extra`: edición extraordinaria, sin folio y marcada como «Special edition».
 * - `prelaunch-daily-test` y `prelaunch-extra-test`: formato definitivo de una diaria o de una
 *   extraordinaria, marcado como prueba de prelanzamiento; no lleva fecha ni número reales.
 * - `prelaunch`: anuncio de prelanzamiento (la portada editorial de la web, en inglés).
 */
export type SocialArtInput =
  | ({ kind: 'daily'; date: IsoDate; cover?: SocialCover } & SocialSong)
  | ({ kind: 'extra'; date: IsoDate; cover?: SocialCover } & SocialSong)
  | ({ kind: 'prelaunch-daily-test' } & SocialSong)
  | ({ kind: 'prelaunch-extra-test' } & SocialSong)
  | { kind: 'prelaunch' };

export type SocialArtKind = SocialArtInput['kind'];

/**
 * La imagen sale sin título, artista ni álbum, que siguen en el texto del post:
 * - `glyph-coverage`: algún carácter no está en las fuentes empaquetadas (p. ej. japonés).
 * - `text-length`: los nombres no entran en el espacio ni con el cuerpo mínimo.
 */
export type SocialArtDegradation = 'glyph-coverage' | 'text-length';

export interface SocialArtImage {
  bytes: Uint8Array;
  contentType: 'image/jpeg';
  width: number;
  height: number;
  degraded?: SocialArtDegradation;
}

/** Puerto del renderizador. La implementación real usa resvg (WASM) y jpeg-js. */
export interface SocialArtRenderer {
  render(input: SocialArtInput): SocialArtImage;
}

/** Medidas en px del arte final. Instagram acepta de 4:5 a 1,91:1 y hasta 1440 px de ancho. */
export const SOCIAL_ART_WIDTH = 1080;
export const SOCIAL_ART_HEIGHT = 1350;

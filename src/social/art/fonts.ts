/**
 * Fuentes del arte social: instancias estáticas de Newsreader y Source Sans 3 con los alfabetos
 * de la web (latín, latín extendido y vietnamita; Source Sans suma griego y cirílico). Las genera
 * `scripts/social-fonts.py`; cada peso es una familia propia porque resvg no lee ejes variables.
 */

/** Ruta de las fuentes en el repositorio. La Lambda recibe la suya al cargar el renderizador. */
export const SOCIAL_FONTS_DIR = 'assets/social/fonts';

export const FONT_FILES = ['NR520', 'NR600', 'SS400', 'SS600', 'SS650', 'SS700'] as const;
export const CJK_FILE = 'NotoSansCJKjp-Regular.otf';
export const CJK_FAMILY = 'Noto Sans CJK JP';
export type FontFamily = (typeof FONT_FILES)[number] | typeof CJK_FAMILY;

export const usesCjk = (text: string) =>
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text);
export const titleFamily = (text: string): FontFamily => (usesCjk(text) ? CJK_FAMILY : 'NR520');

/**
 * Ascendente y descendente (em) con que el navegador ubica la línea base en una caja de línea.
 * Son los de la web, para reproducir su composición.
 */
const METRICS = { NR: [0.735, 0.265], SS: [1.024, 0.4] } as const;

/** Distancia desde el borde superior de una caja de línea de alto `lineHeight * size` a la base. */
export function baseline(family: FontFamily, size: number, lineHeight: number): number {
  const [ascent, descent] = METRICS[family.startsWith('NR') ? 'NR' : 'SS'];
  return ((lineHeight - (ascent + descent)) / 2 + ascent) * size;
}

/**
 * Caracteres que la fuente puede dibujar, según su tabla `cmap` (subtablas Unicode de formato 4
 * y 12). Sirve para no mandar a resvg un texto que saldría con cuadros vacíos.
 */
export function cmapCoverage(font: Uint8Array): Set<number> {
  const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
  const tables = view.getUint16(4);
  let cmap = -1;
  for (let i = 0; i < tables; i++) {
    const record = 12 + i * 16;
    if (view.getUint32(record) === 0x636d6170) cmap = view.getUint32(record + 8);
  }
  if (cmap < 0) throw new Error('La fuente no tiene tabla cmap');

  const covered = new Set<number>();
  const subtables = view.getUint16(cmap + 2);
  for (let i = 0; i < subtables; i++) {
    const platform = view.getUint16(cmap + 4 + i * 8);
    const encoding = view.getUint16(cmap + 6 + i * 8);
    const unicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
    if (!unicode) continue;
    const offset = cmap + view.getUint32(cmap + 8 + i * 8);
    const format = view.getUint16(offset);
    if (format === 4) readFormat4(view, offset, covered);
    else if (format === 12) readFormat12(view, offset, covered);
  }
  if (covered.size === 0) throw new Error('La fuente no tiene una cmap Unicode legible');
  return covered;
}

function readFormat4(view: DataView, offset: number, covered: Set<number>) {
  const segments = view.getUint16(offset + 6) / 2;
  const ends = offset + 14;
  const starts = ends + segments * 2 + 2;
  const deltas = starts + segments * 2;
  const rangeOffsets = deltas + segments * 2;
  for (let s = 0; s < segments; s++) {
    const end = view.getUint16(ends + s * 2);
    const start = view.getUint16(starts + s * 2);
    const delta = view.getInt16(deltas + s * 2);
    const rangeOffset = view.getUint16(rangeOffsets + s * 2);
    for (let code = start; code <= end && code !== 0xffff; code++) {
      let glyph: number;
      if (rangeOffset === 0) {
        glyph = (code + delta) & 0xffff;
      } else {
        const at = rangeOffsets + s * 2 + rangeOffset + (code - start) * 2;
        const raw = view.getUint16(at);
        glyph = raw === 0 ? 0 : (raw + delta) & 0xffff;
      }
      if (glyph !== 0) covered.add(code);
    }
  }
}

function readFormat12(view: DataView, offset: number, covered: Set<number>) {
  const groups = view.getUint32(offset + 12);
  for (let g = 0; g < groups; g++) {
    const group = offset + 16 + g * 12;
    const start = view.getUint32(group);
    const end = view.getUint32(group + 4);
    const glyph = view.getUint32(group + 8);
    for (let code = start; code <= end; code++) {
      if (glyph + (code - start) !== 0) covered.add(code);
    }
  }
}

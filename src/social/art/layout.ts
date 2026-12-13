import type { FontFamily } from './fonts.ts';

/** Ancho en px de una línea de texto, con el tracking indicado. Lo resuelve el renderizador. */
export type MeasureText = (
  text: string,
  family: FontFamily,
  size: number,
  letterSpacing?: number,
) => number;

export interface WrapOptions {
  width: number;
  family: FontFamily;
  size: number;
  letterSpacing?: number;
  measure: MeasureText;
}

/**
 * Corta el texto en líneas que entran en `width`, como el navegador: por palabras y, si una
 * palabra sola no entra, por caracteres (`overflow-wrap: anywhere`). Nunca recorta el texto.
 */
export function wrapText(text: string, options: WrapOptions): string[] {
  const fits = (line: string) =>
    options.measure(line, options.family, options.size, options.letterSpacing) <= options.width;
  const lines: string[] = [];
  let current = '';
  for (const word of text.trim().split(/\s+/u).filter(Boolean)) {
    const candidate = current ? `${current} ${word}` : word;
    if (fits(candidate)) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    current = '';
    if (fits(word)) {
      current = word;
      continue;
    }
    for (const char of word) {
      if (current && !fits(current + char)) {
        lines.push(current);
        current = '';
      }
      current += char;
    }
  }
  if (current) lines.push(current);
  return lines;
}

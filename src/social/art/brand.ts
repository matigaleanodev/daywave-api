/**
 * Piezas de la identidad de la web (DESIGN.md del front) en SVG: paleta lino, marino y ámbar, isotipo, vinilo
 * decorativo y funda de Daywave. Medidas en px CSS de la web; la composición las escala.
 */
import { baseline, CJK_FAMILY, type FontFamily } from './fonts.ts';
import type { MeasureText } from './layout.ts';

/** Identidad definitiva (lino, marino y ámbar), tema claro: el único aprobado para redes. */
export const PALETTE = {
  background: '#f3e8d5',
  surface: '#e6dcc8',
  special: '#eadfc8',
  foreground: '#192a42',
  muted: '#4f5a68',
  accent: '#192a42',
  editionAccent: '#8a5200',
  editionLine: '#eca126',
  rule: '#c7bcaa',
  record: '#121418',
  groove: '#343a45',
  label: '#192a42',
  labelInk: '#f3e8d5',
  ring: '#eca126',
} as const;

const C = PALETTE;

export const escapeXml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const num = (value: number) => String(Math.round(value * 100) / 100);
/** Más decimales para el texto diminuto de la etiqueta. */
const fine = (value: number) => String(Math.round(value * 1000) / 1000);

export interface TextOptions {
  family: FontFamily;
  size: number;
  fill: string;
  letterSpacing?: number;
  anchor?: 'start' | 'middle' | 'end';
}

export function svgText(x: number, y: number, value: string, options: TextOptions): string {
  const spacing = options.letterSpacing ? ` letter-spacing="${num(options.letterSpacing)}"` : '';
  const anchor =
    options.anchor && options.anchor !== 'start' ? ` text-anchor="${options.anchor}"` : '';
  return `<text x="${num(x)}" y="${num(y)}" font-family="${options.family === CJK_FAMILY ? CJK_FAMILY : `${options.family}, ${CJK_FAMILY}`}" font-size="${num(options.size)}" fill="${options.fill}"${spacing}${anchor}>${escapeXml(value)}</text>`;
}

export const rect = (x: number, y: number, width: number, height: number, fill: string) =>
  `<rect x="${num(x)}" y="${num(y)}" width="${num(width)}" height="${num(height)}" fill="${fill}"/>`;

/** Filete doble de 5 px (2 + 1 + 2) que abre cada vista. */
export const ruleDouble = (x: number, y: number, width: number) =>
  rect(x, y, width, 2, C.editionLine) + rect(x, y + 3, width, 2, C.editionLine);

const GROOVES = [49, 44, 39, 34, 29];

/** Isotipo (`public/daywave-mark.svg`, símbolo `#record`) en una caja de `size` px. */
export function mark(x: number, y: number, size: number): string {
  const grooves = GROOVES.map((r) => `<circle cx="60" cy="60" r="${r}"/>`).join('');
  return `<g transform="translate(${num(x)} ${num(y)}) scale(${num(size / 120)})"><circle cx="60" cy="60" r="56" fill="${C.record}"/><g fill="none" stroke-width="1" stroke="${C.groove}">${grooves}</g><circle cx="60" cy="60" r="21" fill="${C.label}" stroke="${C.ring}" stroke-width="2"/><circle cx="60" cy="60" r="3.5" fill="${C.record}"/></g>`;
}

/** Wordmark del encabezado: isotipo de 0,9 em, 0,2 em de aire y «daywave» en 600, −0,02 em. */
export function lockup(x: number, centerY: number, size: number): string {
  const markSize = 0.9 * size;
  const lineTop = centerY - (1.5 * size) / 2;
  return (
    mark(x, centerY - markSize / 2, markSize) +
    svgText(x + markSize + 0.2 * size, lineTop + baseline('SS600', size, 1.5), 'daywave', {
      family: 'SS600',
      size,
      fill: C.foreground,
      letterSpacing: -0.02 * size,
    })
  );
}

const RIM = 'DAYWAVE · ONE DAY. ONE SONG. ONE WORLD. ·';
/** Largo de una vuelta del texto de la etiqueta (2π·15), como `textLength="93"` en la web. */
const LABEL_LENGTH = 93;

/**
 * resvg no admite `textLength`: se ajusta el cuerpo o el tracking para que la etiqueta dé una
 * vuelta, como en la web, sin que el final de una fecha larga se salga del círculo.
 */
export function fitLabel(label: string, measure: MeasureText) {
  const natural = measure(label, 'SS700', 4, 0.55);
  if (natural > LABEL_LENGTH) {
    const k = LABEL_LENGTH / natural;
    return { size: 4 * k, letterSpacing: 0.55 * k };
  }
  return { size: 4, letterSpacing: 0.55 + (LABEL_LENGTH - natural) / [...label].length };
}

let vinylIds = 0;

export interface VinylOptions {
  x: number;
  y: number;
  size: number;
  label: string;
  number?: string | undefined;
  measure: MeasureText;
  rotate?: number;
}

/** `<app-vinyl-record>` en una caja cuadrada, girado como el arte de estreno en reposo. */
export function vinyl(options: VinylOptions): string {
  const id = `v${++vinylIds}`;
  const scale = options.size / 112;
  const grooves = GROOVES.map((r) => `<circle cx="60" cy="60" r="${r}"/>`).join('');
  const label = fitLabel(options.label, options.measure);
  return `<g transform="translate(${num(options.x)} ${num(options.y)}) scale(${num(scale)}) translate(-4 -4)">
<defs><linearGradient id="${id}-sheen" x1="0" x2="1"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#fff" stop-opacity=".07"/></linearGradient><path id="${id}-rim" d="M60 8.5a51.5 51.5 0 1 1-.01 0"/><path id="${id}-label" d="M60 45a15 15 0 1 1-.01 0"/></defs>
<g transform="rotate(${options.rotate ?? 50} 60 60)">
<circle cx="60" cy="60" r="56" fill="${C.record}"/>
<g fill="none" stroke="${C.groove}" stroke-width="0.7">${grooves}</g>
<path d="M60 4a56 56 0 0 1 48 27L60 60z" fill="url(#${id}-sheen)"/>
<g fill="none" stroke="#fff" stroke-linecap="round" stroke-opacity="0.22" stroke-width="2.4"><path d="M60 13.5a46.5 46.5 0 0 1 35.6 16.6"/><path d="M60 106.5a46.5 46.5 0 0 1-35.6-16.6"/></g>
<text font-family="SS700" font-size="3.6" letter-spacing="1.1" fill="${C.ring}"><textPath href="#${id}-rim">${RIM}</textPath></text>
<circle cx="60" cy="60" r="22" fill="${C.label}" stroke="${C.ring}" stroke-width="0.9"/>
<text font-family="SS700" font-size="${fine(label.size)}" letter-spacing="${fine(label.letterSpacing)}" fill="${C.labelInk}"><textPath href="#${id}-label">${escapeXml(options.label)}</textPath></text>
${options.number ? `<text font-family="NR600" font-size="7.5" x="60" y="56" text-anchor="middle" fill="${C.labelInk}">${escapeXml(options.number)}</text>` : ''}
<circle cx="60" cy="60" r="3.5" fill="${C.record}"/>
</g></g>`;
}

export interface SleeveOptions {
  x: number;
  y: number;
  /** Ancho de la caja del arte; la funda ocupa el 70 % y el vinilo asoma a la derecha. */
  width: number;
  number?: string;
  label: string;
  numberSize?: number;
  special?: boolean;
  /** Tapa del disco como `data:` URI: reemplaza la funda de Daywave. */
  cover?: string;
  measure: MeasureText;
}

/**
 * `<app-launch-art>`: funda de Daywave con el número en ámbar y el wordmark, y el vinilo detrás.
 * Con `cover`, la funda es la tapa del disco (Cover Art Archive) y el vinilo sigue detrás.
 */
export function sleeve(options: SleeveOptions): { svg: string; height: number } {
  const { x, y, width } = options;
  const side = (options.special ? 0.59 : 0.68) * width;
  const rem = 16;
  const record = vinyl({
    x: x + (options.special ? 0.33 : 0.34) * width,
    y: y + (options.special ? -0.04 : 0.02) * side,
    size: (options.special ? 0.67 : 0.66) * width,
    ...(options.special && { rotate: 112 }),
    label: options.label,
    number: options.number,
    measure: options.measure,
  });
  if (options.cover) {
    // La tapa ocupa la funda entera, recortada al cuadrado, con el mismo filete de borde.
    const cover =
      `<image x="${num(x)}" y="${num(y)}" width="${num(side)}" height="${num(side)}" preserveAspectRatio="xMidYMid slice" href="${escapeXml(options.cover)}"/>` +
      `<rect x="${num(x + 0.5)}" y="${num(y + 0.5)}" width="${num(side - 1)}" height="${num(side - 1)}" fill="none" stroke="${C.rule}" stroke-width="1"/>`;
    return { svg: record + cover, height: side };
  }
  const wordmark = 1.7 * rem;
  const wordmarkTop = y + side - 1 - 1.1 * rem - wordmark;
  const jacket =
    `<rect x="${num(x + 0.5)}" y="${num(y + 0.5)}" width="${num(side - 1)}" height="${num(side - 1)}" fill="${options.special ? C.special : C.surface}" stroke="${C.rule}" stroke-width="1"/>` +
    svgText(
      x + (options.number ? 1 : 12) + 1.1 * rem,
      wordmarkTop + baseline('SS600', wordmark, 1),
      'daywave',
      {
        family: 'SS600',
        size: wordmark,
        fill: C.foreground,
        letterSpacing: -0.02 * wordmark,
      },
    );
  if (!options.number || !options.numberSize) {
    const imprint = options.special ? C.accent : C.editionLine;
    const spine = rect(x + 12, y + 12, 2, side - 24, imprint);
    return { svg: record + jacket + spine, height: side };
  }
  // El número no puede salirse de la funda: «EXTRA» es más ancho que «001».
  const room = side - 2 - 2 * 1.1 * rem;
  const natural = options.measure(
    options.number,
    'NR520',
    options.numberSize,
    -0.045 * options.numberSize,
  );
  const size = natural > room ? (options.numberSize * room) / natural : options.numberSize;
  const number = svgText(
    x + 1.1 * rem,
    y + 1.4 * rem + baseline('NR520', size, 0.78),
    options.number,
    {
      family: 'NR520',
      size,
      fill: C.editionAccent,
      letterSpacing: -0.045 * size,
    },
  );
  return { svg: record + jacket + number, height: side };
}

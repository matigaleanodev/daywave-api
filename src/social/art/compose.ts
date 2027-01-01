/**
 * Composición del arte social (1080 × 1350, 4:5). Se diseña en px CSS de la web sobre 720 × 900
 * y se escala ×1,5, igual que las imágenes de redes aprobadas. Cabecera de edición como la web
 * (folio, antetítulo y fecha), canción en el orden de la página y, abajo, la funda de Daywave con
 * el vinilo de la edición. Todo en inglés y en el tema claro.
 */
import { PREVIEW_EDITION_LABEL } from '../types.ts';
import { isIsoDate, type IsoDate } from '../../shared/dates.ts';
import { lockup, PALETTE as C, rect, ruleDouble, sleeve, svgText } from './brand.ts';
import { baseline, CJK_FAMILY, titleFamily, type FontFamily } from './fonts.ts';
import { wrapText, type MeasureText } from './layout.ts';
import {
  SOCIAL_ART_HEIGHT,
  SOCIAL_ART_WIDTH,
  type SocialArtDegradation,
  type SocialArtInput,
  type SocialCover,
  type SocialSong,
} from './types.ts';

export interface ArtTools {
  measure: MeasureText;
  /** Si la fuente puede dibujar todos los caracteres del texto. */
  covers: (text: string, family: FontFamily) => boolean;
}

export interface ComposedArt {
  svg: string;
  degraded?: SocialArtDegradation;
  /** Cuerpo y líneas del título, para pruebas y diagnóstico. */
  titleSize?: number;
  titleLines: string[];
}

export const SOCIAL_DOMAIN = 'daywave.club';
const SLOGAN = 'One day. One song. One world.';
/** Año con folio. Fuera de él, la web conserva la fecha y omite el número (DESIGN.md). */
const FOLIO_YEAR = '2027';
const LAUNCH = 'LAUNCHING JANUARY 1, 2027';

const SCALE = SOCIAL_ART_WIDTH / 720;
const W = 720;
const M = 60;
const CW = W - 2 * M;

const englishDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' });
/** «JANUARY 1, 2027»: la fecha civil de la edición en el formato largo de la web en inglés. */
export const formatEditionDate = (date: IsoDate) =>
  englishDate.format(new Date(`${date}T00:00:00Z`)).toUpperCase();

/** Número de edición: día del año con tres cifras, solo en 2027. */
export function folioOf(date: IsoDate): string | undefined {
  if (!date.startsWith(FOLIO_YEAR)) return undefined;
  const day =
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${FOLIO_YEAR}-01-01T00:00:00Z`)) / 86_400_000;
  return String(day + 1).padStart(3, '0');
}

interface EditionHead {
  folio?: string | undefined;
  kicker: string;
  dateLine: string;
  special: boolean;
}

function headOf(input: Exclude<SocialArtInput, { kind: 'prelaunch' }>): EditionHead {
  if (input.kind === 'prelaunch-daily-test' || input.kind === 'prelaunch-extra-test') {
    const special = input.kind === 'prelaunch-extra-test';
    return {
      folio: '000',
      kicker: PREVIEW_EDITION_LABEL,
      dateLine: `${special ? 'SPECIAL' : 'DAILY'} EDITION · ${LAUNCH}`,
      special,
    };
  }
  const special = input.kind === 'extra';
  return {
    folio: special ? undefined : folioOf(input.date),
    kicker: special ? 'SPECIAL EDITION' : 'DAILY EDITION',
    dateLine: formatEditionDate(input.date),
    special,
  };
}

function validate(input: SocialArtInput) {
  if (input.kind === 'prelaunch') return;
  if ((input.kind === 'daily' || input.kind === 'extra') && !isIsoDate(input.date)) {
    throw new Error(`Fecha inválida para el arte social: ${input.date}`);
  }
  for (const field of ['title', 'artist', 'album'] as const) {
    if (!input[field]?.trim()) throw new Error(`Falta ${field} para el arte social`);
  }
  if (!Number.isInteger(input.releaseYear) || input.releaseYear < 1) {
    throw new Error('Año de publicación inválido para el arte social');
  }
}

const coverDataUri = (cover: SocialCover) =>
  `data:${cover.contentType};base64,${Buffer.from(cover.bytes).toString('base64')}`;

const canvas = (inner: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${SOCIAL_ART_WIDTH}" height="${SOCIAL_ART_HEIGHT}" viewBox="0 0 ${SOCIAL_ART_WIDTH} ${SOCIAL_ART_HEIGHT}">` +
  `<rect width="${SOCIAL_ART_WIDTH}" height="${SOCIAL_ART_HEIGHT}" fill="${C.background}"/>` +
  `<g transform="scale(${SCALE})">${inner}</g></svg>`;

/** Encabezado de marca y filetes de apertura, comunes a todas las piezas. */
function masthead(): { svg: string; bottom: number } {
  return {
    svg: lockup(M, 70, 21.6) + rect(M, 104, CW, 1, C.rule) + ruleDouble(M, 128, CW),
    bottom: 133,
  };
}

const caps = { family: 'SS650' as const, size: 13, letterSpacing: 13 * 0.12 };

function editionHeader(head: EditionHead, top: number) {
  const accent = head.special ? C.accent : C.editionAccent;
  const line = head.special ? C.accent : C.editionLine;
  const svg =
    svgText(M, top + 12, head.kicker, { ...caps, fill: accent }) +
    svgText(M, top + 34, head.dateLine, { ...caps, fill: C.muted }) +
    (head.folio
      ? svgText(W - M, top + 32, head.folio, {
          family: 'NR520',
          size: 39,
          fill: accent,
          anchor: 'end',
        })
      : '') +
    rect(M, top + 52, CW, head.special ? 3 : 1, line);
  return { svg, bottom: top + 55 };
}

interface SongLayout {
  svg: string;
  titleSize: number;
  titleLines: string[];
  bottom: number;
}

const TITLE_SIZES = [58, 54, 50, 46, 42, 38, 34, 30];
const ARTIST_SIZES = [24, 21, 18];

/**
 * Título, artista y «álbum · año» en el espacio disponible. Prueba cuerpos de mayor a menor;
 * nunca recorta. Devuelve `undefined` si ni el cuerpo mínimo alcanza.
 */
function layoutSong(
  song: SocialSong,
  top: number,
  bottom: number,
  measure: MeasureText,
): SongLayout | undefined {
  const albumLine = `${song.album.trim()} · ${song.releaseYear}`;
  const albumLines = wrapText(albumLine, { width: CW, family: 'SS400', size: 17, measure });
  const family = titleFamily(song.title);
  const leading = family === CJK_FAMILY ? 1.14 : 0.99;
  for (const titleSize of TITLE_SIZES) {
    const tracking = (family === CJK_FAMILY ? -0.018 : -0.034) * titleSize;
    const titleLines = wrapText(song.title, {
      width: CW,
      family,
      size: titleSize,
      letterSpacing: tracking,
      measure,
    });
    if (titleLines.length > (titleSize <= 42 ? 4 : 3)) continue;
    for (const artistSize of ARTIST_SIZES) {
      const artistLines = wrapText(song.artist, {
        width: CW,
        family: 'SS650',
        size: artistSize,
        measure,
      });
      if (artistLines.length > 2 || albumLines.length > 2) continue;
      const height =
        titleLines.length * leading * titleSize +
        14 +
        artistLines.length * 1.16 * artistSize +
        8 +
        albumLines.length * 17 * 1.5;
      if (top + height > bottom) continue;

      let y = top;
      let svg = '';
      for (const line of titleLines) {
        svg += svgText(M, y + baseline(family, titleSize, leading), line, {
          family,
          size: titleSize,
          fill: C.foreground,
          letterSpacing: tracking,
        });
        y += leading * titleSize;
      }
      y += 14;
      for (const line of artistLines) {
        svg += svgText(M, y + baseline('SS650', artistSize, 1.16), line, {
          family: 'SS650',
          size: artistSize,
          fill: C.foreground,
        });
        y += 1.16 * artistSize;
      }
      y += 8;
      for (const line of albumLines) {
        svg += svgText(M, y + baseline('SS400', 17, 1.5), line, {
          family: 'SS400',
          size: 17,
          fill: C.muted,
        });
        y += 17 * 1.5;
      }
      return { svg, titleSize, titleLines, bottom: y };
    }
  }
  return undefined;
}

function coverage(song: SocialSong, covers: ArtTools['covers']) {
  return (
    covers(song.title, titleFamily(song.title)) &&
    covers(song.artist, 'SS650') &&
    covers(`${song.album} · ${song.releaseYear}`, 'SS400')
  );
}

const CLOSING = 836;
const ART_MIN = 300;
const ART_MAX = 445;
const ART_GAP = 32;

/** Pie bajo el filete de cierre: lema a la izquierda y dominio a la derecha. */
function footer(withSlogan: boolean, special = false): string {
  const y = CLOSING + 3 + 34;
  return (
    rect(M, CLOSING, CW, 3, special ? C.accent : C.editionLine) +
    (withSlogan ? svgText(M, y, SLOGAN, { family: 'SS600', size: 16, fill: C.accent }) : '') +
    svgText(W - M, y, SOCIAL_DOMAIN, { family: 'SS400', size: 15, fill: C.muted, anchor: 'end' })
  );
}

/** Ancho del arte para el espacio que deja el texto: crece hasta ART_MAX. */
const artWidthFor = (textBottom: number) =>
  Math.min(ART_MAX, Math.max(ART_MIN, (CLOSING - ART_GAP - (textBottom + ART_GAP)) / 0.7));

function composeEdition(
  input: Exclude<SocialArtInput, { kind: 'prelaunch' }>,
  tools: ArtTools,
): ComposedArt {
  const head = headOf(input);
  const top = masthead();
  const header = editionHeader(head, top.bottom + 21);
  const textTop = header.bottom + 26;

  let degraded: SocialArtDegradation | undefined;
  let song: SongLayout | undefined;
  if (!coverage(input, tools.covers)) {
    degraded = 'glyph-coverage';
  } else {
    song = layoutSong(input, textTop, CLOSING - ART_GAP - 0.7 * ART_MIN - ART_GAP, tools.measure);
    if (!song) degraded = 'text-length';
  }

  const artWidth = artWidthFor(song?.bottom ?? textTop);
  const visualTop = (song?.bottom ?? textTop) + ART_GAP;
  const visualBottom = CLOSING - ART_GAP;
  const art = sleeve({
    x: head.special ? W - M - artWidth : (W - artWidth) / 2,
    y: (visualTop + visualBottom - 0.7 * artWidth) / 2,
    width: artWidth,
    special: head.special,
    label: 'DAYWAVE · ONE DAY. ONE SONG. ONE WORLD. · ',
    ...('cover' in input && input.cover && { cover: coverDataUri(input.cover) }),
    measure: tools.measure,
  });

  const inner = art.svg + top.svg + header.svg + (song?.svg ?? '') + footer(true, head.special);
  return {
    svg: canvas(inner),
    ...(degraded ? { degraded } : {}),
    ...(song ? { titleSize: song.titleSize } : {}),
    titleLines: song?.titleLines ?? [],
  };
}

const LAUNCH_TITLE = ['One song', 'shared', 'every day.'];
const LAUNCH_DESCRIPTION = 'A song to listen to and a short note to help you into it.';

/**
 * Portada editorial de prelanzamiento en inglés: la composición de la imagen aprobada para
 * Instagram (vista móvil de la web), con los textos de `/en`.
 */
function composePrelaunch(tools: ArtTools): ComposedArt {
  const top = masthead();
  let y = top.bottom + 24;
  let svg = top.svg;
  svg += svgText(M, y + baseline('SS650', 14, 1.5), LAUNCH, {
    family: 'SS650',
    size: 14,
    fill: C.editionAccent,
    letterSpacing: 1.4,
  });
  y += 21 + 17.6;
  const T = 65;
  for (const line of LAUNCH_TITLE) {
    svg += svgText(M, y + baseline('NR520', T, 0.99), line, {
      family: 'NR520',
      size: T,
      fill: C.foreground,
      letterSpacing: -0.034 * T,
    });
    y += 0.99 * T;
  }
  y += 16;
  for (const line of wrapText(LAUNCH_DESCRIPTION, {
    width: 420,
    family: 'SS400',
    size: 18,
    measure: tools.measure,
  })) {
    svg += svgText(M, y + baseline('SS400', 18, 1.5), line, {
      family: 'SS400',
      size: 18,
      fill: C.muted,
    });
    y += 27;
  }
  const artWidth = 360;
  const art = sleeve({
    x: M,
    y: CLOSING - ART_GAP - 0.7 * artWidth,
    width: artWidth,
    number: '001',
    label: 'DAYWAVE · EDITION 001 · JANUARY 1, 2027 · ',
    numberSize: 86,
    measure: tools.measure,
  });
  svg = art.svg + svg + footer(true);
  return { svg: canvas(svg), titleLines: [] };
}

export function composeSocialArt(input: SocialArtInput, tools: ArtTools): ComposedArt {
  validate(input);
  return input.kind === 'prelaunch' ? composePrelaunch(tools) : composeEdition(input, tools);
}

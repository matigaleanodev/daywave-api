/**
 * Texto del post diario en X. Formato definitivo:
 *
 *   {título} · {artista} ({año})
 *
 *   {nota de X en inglés, completa}
 *
 *   #{Artista} #{Álbum} #{Canción}
 *   {enlace permanente a la edición}
 *
 * Todo sale de los metadatos y de una nota escrita a mano: no hay texto generado. Los hashtags
 * repetidos o sin letras se omiten (si no queda ninguno, tampoco la línea). Nunca se recorta: si
 * el contenido completo supera el límite de X, se devuelve entero con su peso y `TOO_LONG`.
 */

/** Límite de X para cuentas sin suscripción, en peso ponderado. */
export const X_POST_MAX_WEIGHT = 280;
/** X acorta toda URL a t.co: cada una pesa 23, sin importar su largo. */
export const X_URL_WEIGHT = 23;

export const xEditionUrl = (date: string) => `https://daywave.club/tracks/${date}`;
/** Enlace con el dominio anterior, presente en posts publicados antes del cambio. */
export const xLegacyEditionUrl = (date: string) =>
  `https://daywave.matiasgaleano.dev/tracks/${date}`;

// Solo se admite el enlace permanente. Detecta URLs explícitas y dominios en el texto editorial
// o en los metadatos, antes de sumar el peso reservado para la única URL de la composición.
const ADDITIONAL_URL =
  /https?:\/\/|www\.|(?<![\p{L}\p{M}\p{N}-])[\p{L}\p{N}][\p{L}\p{M}\p{N}-]*\.(?:xn--[a-z0-9-]+|(?:\p{L}\p{M}*){2,})(?![\p{L}\p{M}\p{N}-])/iu;
/** El texto trae un enlace o dominio además del enlace permanente que agrega la composición. */
export const hasAdditionalUrl = (value: string) => ADDITIONAL_URL.test(value.normalize('NFC'));
const EDITION_URL = /^https:\/\/[^/\s]+\/tracks\/\d{4}-\d{2}-\d{2}$/;

/**
 * Rangos que X cuenta como un carácter (twitter-text v3): latín con acentos, griego, cirílico,
 * espacios y puntuación general. El resto pesa dos.
 */
const LIGHT_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x10ff],
  [0x2000, 0x200d],
  [0x2010, 0x201f],
  [0x2032, 0x2037],
];

export interface XPostSource {
  title: string;
  artist: string;
  album: string;
  releaseYear: number;
  /** Nota en inglés para X: la `xNote` editorial o, en el bot heredado, `descriptionEn`. */
  note?: string;
}

export type XPostResult =
  | { ok: true; text: string; hashtags: string[]; weight: number }
  | { ok: false; reason: 'TOO_LONG'; text: string; hashtags: string[]; weight: number }
  | { ok: false; reason: 'INCOMPLETE_TRACK' | 'EMOJI_NOT_ALLOWED' | 'ADDITIONAL_URL' };

/** Peso del texto según X. Cada URL indicada, si aparece, pesa X_URL_WEIGHT. */
export function xWeightedLength(text: string, urls: readonly string[] = []): number {
  let rest = text.normalize('NFC');
  let weight = 0;
  for (const url of urls) {
    const parts = rest.split(url);
    weight += (parts.length - 1) * X_URL_WEIGHT;
    rest = parts.join('');
  }
  for (const char of rest) {
    const code = char.codePointAt(0)!;
    weight += LIGHT_RANGES.some(([from, to]) => code >= from && code <= to) ? 1 : 2;
  }
  return weight;
}

/** Quita sufijos de versión al final ("- Remastered", "(Mono)", "[2015 Mix]"), si queda algo. */
function stripVersionSuffix(value: string): string {
  let current = value;
  for (;;) {
    const next = current
      .replace(/\s*[([][^()[\]]*[)\]]\s*$/u, '')
      .replace(/\s+-\s+.*$/u, '')
      .trim();
    if (next === current) return current;
    if (next === '') return current;
    current = next;
  }
}

/**
 * Hashtag determinista en PascalCase: sin apóstrofos ni separadores, cada palabra con mayúscula
 * inicial y el resto intacto (respeta "OutKast"). Letras con acento se conservan porque X las
 * admite. Sin letras (p. ej. "1989") no hay hashtag: X no enlaza los formados solo por cifras.
 */
export function toHashtag(value: string): string | undefined {
  const base = stripVersionSuffix(value.normalize('NFC').trim()).replace(/['’`´]/gu, '');
  const words = base.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  const tag = words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('');
  return /\p{L}/u.test(tag) ? `#${tag}` : undefined;
}

/** Hashtags de artista, álbum y canción, en ese orden, sin vacíos ni repetidos. */
export function buildHashtags(source: Pick<XPostSource, 'artist' | 'album' | 'title'>): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const value of [source.artist, source.album, source.title]) {
    const tag = toHashtag(value);
    if (!tag) continue;
    const key = tag.toLocaleLowerCase('und');
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

/** Arma el post de una edición. `editionUrl` es el enlace permanente HTTPS de esa fecha. */
export function composeXPost(source: XPostSource, editionUrl: string): XPostResult {
  if (!EDITION_URL.test(editionUrl)) {
    throw new Error('editionUrl must be an HTTPS edition URL (/tracks/YYYY-MM-DD)');
  }
  const title = source.title?.trim();
  const artist = source.artist?.trim();
  const album = source.album?.trim();
  const note = source.note?.trim();
  if (
    !title ||
    !artist ||
    !album ||
    !note ||
    !Number.isInteger(source.releaseYear) ||
    source.releaseYear < 1
  ) {
    return { ok: false, reason: 'INCOMPLETE_TRACK' };
  }

  if ([title, artist, album, note].some(hasAdditionalUrl)) {
    return { ok: false, reason: 'ADDITIONAL_URL' };
  }
  const hashtags = buildHashtags({ artist, album, title });
  const text = [
    `${title} · ${artist} (${source.releaseYear})`,
    '',
    note,
    '',
    ...(hashtags.length > 0 ? [hashtags.join(' ')] : []),
    editionUrl,
  ].join('\n');
  if (/\p{RGI_Emoji}/v.test(text)) return { ok: false, reason: 'EMOJI_NOT_ALLOWED' };
  const weight = xWeightedLength(text, [editionUrl]);

  if (weight > X_POST_MAX_WEIGHT) return { ok: false, reason: 'TOO_LONG', text, hashtags, weight };
  return { ok: true, text, hashtags, weight };
}

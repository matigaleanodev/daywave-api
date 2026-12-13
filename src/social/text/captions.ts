/**
 * Textos en inglés de Daywave para Instagram, Facebook y Threads.
 *
 *   {cabecera: edición diaria con número y fecha, edición especial o prueba de prelanzamiento}
 *
 *   {título} · {artista} ({año})
 *
 *   {nota editorial en inglés, completa}
 *
 *   {enlace permanente en inglés}
 *
 *   {hashtags: artista, álbum y canción; en Threads solo el del artista, que es su tema}
 *
 * El número de edición sigue la regla de la web (DESIGN.md): solo en 2027, como el arte; fuera de
 * 2027 la cabecera lleva solo la fecha.
 *
 * Todo sale de los metadatos y de la nota escrita a mano: no hay texto generado. El enlace va
 * literal porque la reconciliación busca la publicación propia por él. Nunca se recorta la nota:
 * si Threads no entra en 500 caracteres se quita el tema y, en la diaria, la cabecera (la imagen
 * ya muestra número y fecha); si aun así no entra, `TOO_LONG`. La extraordinaria y la prueba de
 * prelanzamiento conservan siempre su marca.
 */
import { buildHashtags, hasAdditionalUrl, toHashtag } from '../../x-posts/post-text.ts';
import { folioOf } from '../art/compose.ts';
import { PREVIEW_EDITION_LABEL, type SocialChannel, type SocialEdition } from '../types.ts';

/** Límite del texto de una publicación de Instagram (caption). */
export const INSTAGRAM_CAPTION_MAX = 2200;
/** Límite de Threads; cada emoji cuenta sus bytes UTF-8, pero aquí no se admiten emojis. */
export const THREADS_TEXT_MAX = 500;
/** Límite de una publicación de página de Facebook. */
export const FACEBOOK_MESSAGE_MAX = 63_206;
/** Threads admite un solo tema por publicación, de 1 a 50 caracteres. */
const THREADS_TOPIC_MAX = 50;
/** Las alternativas de texto de Threads admiten hasta 1000 caracteres. */
const ALT_TEXT_MAX = 1000;

const LIMITS: Record<SocialChannel, number> = {
  instagram: INSTAGRAM_CAPTION_MAX,
  facebook: FACEBOOK_MESSAGE_MAX,
  threads: THREADS_TEXT_MAX,
};

const LAUNCH = 'Daywave launches January 1, 2027.';
const PERMALINK = /^https:\/\/daywave\.matiasgaleano\.dev(?:\/\S*)?$/;

export type SocialTextResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'TOO_LONG'; text: string; length: number }
  | { ok: false; reason: 'INCOMPLETE_TRACK' | 'EMOJI_NOT_ALLOWED' | 'ADDITIONAL_URL' };

/** Fecha editorial en inglés, como la web: "January 1, 2027". */
export function formatEnglishDate(date: string): string {
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${date}T00:00:00Z`));
}

const formatName = (format: 'daily' | 'extra') =>
  format === 'daily' ? 'daily edition' : 'special edition';

function header(edition: SocialEdition): string {
  if (edition.kind === 'prelaunch') {
    const format = formatName(edition.prelaunch?.format ?? 'daily');
    return `${PREVIEW_EDITION_LABEL} · 000 · ${format}. ${LAUNCH}`;
  }
  const date = formatEnglishDate(edition.editionDate);
  if (edition.kind === 'extra') return `Special edition · ${date}`;
  const folio = folioOf(edition.editionDate);
  return `Daily edition${folio ? ` ${folio}` : ''} · ${date}`;
}

function withRomanized(original: string, romanized?: string) {
  const name = romanized?.trim();
  return name && name.toLocaleLowerCase('und') !== original.toLocaleLowerCase('und')
    ? `${original} (${name})`
    : original;
}

const length = (text: string) => [...text].length;

function assemble(parts: { head?: string; body: string[]; tags?: string }): string {
  return [
    ...(parts.head ? [parts.head, ''] : []),
    ...parts.body,
    ...(parts.tags ? ['', parts.tags] : []),
  ].join('\n');
}

/** Texto de una edición para un canal. Lanza si el enlace no es de la web de Daywave. */
export function composeSocialText(
  channel: SocialChannel,
  edition: SocialEdition,
): SocialTextResult {
  if (!PERMALINK.test(edition.permalink)) {
    throw new Error('permalink must be an HTTPS link to daywave.matiasgaleano.dev');
  }
  const title = edition.title?.trim();
  const artist = edition.artist?.trim();
  const album = edition.album?.trim();
  const note = edition.note?.replace(/\r\n?/g, '\n').trim();
  if (
    !title ||
    !artist ||
    !album ||
    !note ||
    !Number.isInteger(edition.releaseYear) ||
    edition.releaseYear < 1
  ) {
    return { ok: false, reason: 'INCOMPLETE_TRACK' };
  }
  const { romanized } = edition;
  const fields = [title, artist, album, note, ...Object.values(romanized ?? {})];
  if (fields.some((value) => /\p{RGI_Emoji}/v.test(value))) {
    return { ok: false, reason: 'EMOJI_NOT_ALLOWED' };
  }
  if (fields.some(hasAdditionalUrl)) return { ok: false, reason: 'ADDITIONAL_URL' };

  const body = [
    `${withRomanized(title, romanized?.title)} · ${withRomanized(artist, romanized?.artist)} (${edition.releaseYear})`,
    '',
    note,
    '',
    edition.permalink,
  ];
  const head = header(edition);

  if (channel !== 'threads') {
    const tags = romanized
      ? [artist, title, romanized.artist, romanized.title, album, romanized.album]
          .flatMap((name) => (name ? [toHashtag(name)] : []))
          .filter((tag): tag is string => Boolean(tag))
          .filter(
            (tag, i, all) =>
              all.findIndex((other) => other.toLowerCase() === tag.toLowerCase()) === i,
          )
          .slice(0, channel === 'instagram' ? 5 : undefined)
      : buildHashtags({ artist, album, title });
    const text = assemble({ head, body, tags: tags.join(' ') });
    const size = length(text);
    return size > LIMITS[channel]
      ? { ok: false, reason: 'TOO_LONG', text, length: size }
      : { ok: true, text };
  }

  const topic = toHashtag(romanized?.artist ?? artist);
  const tags = topic && topic.length - 1 <= THREADS_TOPIC_MAX ? topic : undefined;
  const candidates = [
    assemble({ head, body, tags }),
    assemble({ head, body }),
    ...(edition.kind === 'daily' ? [assemble({ body })] : []),
  ];
  const fits = candidates.find((text) => length(text) <= THREADS_TEXT_MAX);
  if (fits) return { ok: true, text: fits };
  const text = candidates[0]!;
  return { ok: false, reason: 'TOO_LONG', text, length: length(text) };
}

/** Texto alternativo de la imagen: la edición y una descripción de la ilustración. */
export function composeSocialAltText(edition: SocialEdition): string {
  const song = `${withRomanized(edition.title.trim(), edition.romanized?.title)} by ${withRomanized(edition.artist.trim(), edition.romanized?.artist)}, from ${withRomanized(edition.album.trim(), edition.romanized?.album)} (${edition.releaseYear})`;
  let subject: string;
  if (edition.kind === 'prelaunch') {
    subject = `Daywave preview of the ${formatName(edition.prelaunch?.format ?? 'daily')} format`;
  } else {
    const date = formatEnglishDate(edition.editionDate);
    const folio = folioOf(edition.editionDate);
    subject =
      edition.kind === 'extra'
        ? `Daywave special edition, ${date}`
        : `Daywave daily edition${folio ? ` ${folio}` : ''}, ${date}`;
  }
  const alt = `${subject}: ${song}. Illustration of a Daywave record sleeve with a vinyl record.`;
  return [...alt].slice(0, ALT_TEXT_MAX).join('');
}

/**
 * Plantillas de redacción (`draft`) y verificación (`verify`). Cambiarlas exige subir
 * `PROMPT_VERSION`. La entrada se arma con campos permitidos: nada de Spotify ni de enlaces.
 */
import { DESCRIPTION_MAX_LENGTH, DESCRIPTION_MIN_LENGTH } from '../../tracks/description.ts';
import type { CuratorContext } from '../context.ts';
import type { CuratorCandidate, FactSheet, NoteFinding } from '../types.ts';
import type { IsoDate } from '../../shared/dates.ts';

/** Notas aprobadas recientes que ve la redacción, solo para no repetir estructura. */
export const RECENT_NOTES_LIMIT = 12;

export const DRAFT_INSTRUCTIONS = [
  'Sos el redactor de Daywave: una canción por día. Escribí la nota editorial de la canción dada en español (rioplatense neutro, sin voseo marcado) y en inglés, con la misma intención y naturalidad en cada idioma; no son traducciones literales.',
  `Cada nota: un solo párrafo de ${DESCRIPTION_MIN_LENGTH} a ${DESCRIPTION_MAX_LENGTH} caracteres, sin comillas de ningún tipo, sin enlaces, sin hashtags ni emojis.`,
  'Hablá de la música: letra (sin citarla ni parafrasear versos), voz, instrumentos, melodía, atmósfera, emoción, contexto o importancia cultural. No es una entrada de enciclopedia; no hay estructura fija ni obligación de dato histórico; las curiosidades no son relleno.',
  'Hechos: solo los de `facts`, cada uno citado en `claims` con su `factRef`. Nada de premios, rankings, cifras, fechas, declaraciones ni historias que no estén en `facts`. Si no está, no lo afirmes.',
  'Apreciaciones (sonido, atmósfera, emoción): no exigen fuente; van en `claims` como `appreciation` con `factRef` nulo. No atribuyas intenciones al artista ni digas para quién o sobre qué la escribió si no está en `facts`.',
  'Nunca digas que escuchaste la grabación. Si no conocés bien la canción, no inventes características musicales: escribí algo sobrio desde los hechos de la ficha y respondé `confident: false`.',
  'Si la ficha trae una efeméride de duelo o memoria, el tono es sobrio.',
  '`claims` lista todas las afirmaciones de ambas notas, copiando el fragmento tal como aparece en la nota.',
  'La guía editorial y las notas recientes orientan la voz; no copies su estructura ni sus frases.',
].join('\n');

export const VERIFY_INSTRUCTIONS = [
  'Sos el verificador de hechos de Daywave. Recibís dos notas (es, en) y la ficha de hechos de la canción. Listá en `unsupported` cada afirmación factual que la ficha no respalda: fechas, cifras, premios, rankings, álbumes, colaboraciones, historias, declaraciones o intenciones del artista.',
  'Ignorá las opiniones y valoraciones (atmósfera, emoción, sonido, calidad): no son hechos.',
  'Marcá también como `lyrics` cualquier cita o paráfrasis de la letra, y como `listening` cualquier afirmación de haber escuchado la grabación.',
  'Copiá en `excerpt` el fragmento exacto de la nota. Si todo está respaldado, devolvé una lista vacía.',
].join('\n');

const nullable = (type: string) => ({ type: [type, 'null'] });

export const DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['es', 'en', 'claims', 'confident'],
  properties: {
    es: { type: 'string' },
    en: { type: 'string' },
    confident: { type: 'boolean' },
    claims: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['language', 'text', 'kind', 'factRef'],
        properties: {
          language: { type: 'string', enum: ['es', 'en'] },
          text: { type: 'string' },
          kind: { type: 'string', enum: ['fact', 'appreciation'] },
          factRef: nullable('string'),
        },
      },
    },
  },
} as const;

export const VERIFY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['unsupported'],
  properties: {
    unsupported: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['language', 'excerpt', 'kind'],
        properties: {
          language: { type: 'string', enum: ['es', 'en'] },
          excerpt: { type: 'string' },
          kind: { type: 'string', enum: ['fact', 'intent', 'lyrics', 'listening'] },
        },
      },
    },
  },
} as const;

/** Lo que ve el modelo de cada hecho: sin procedencia interna (fuente y referencia quedan acá). */
export const factsForModel = (sheet: FactSheet) =>
  sheet.facts.map(({ id, field, value }) => ({ id, field, value }));

export interface DraftPromptInput {
  date: IsoDate;
  candidate: CuratorCandidate;
  sheet: FactSheet;
  context: Pick<CuratorContext, 'guide' | 'recentNotes'>;
  /** Hallazgos de la redacción anterior, para la única re-redacción. */
  previous?: { es: string; en: string; findings: NoteFinding[] };
}

export function draftInput({ date, candidate, sheet, context, previous }: DraftPromptInput) {
  return {
    date,
    song: { title: candidate.title, artist: candidate.artist },
    rationale: {
      artistic: candidate.rationale.artistic,
      uncertainty: candidate.rationale.uncertainty,
    },
    unfamiliar: candidate.unfamiliar,
    facts: factsForModel(sheet),
    guide: context.guide.markdown,
    recentNotes: context.recentNotes
      .slice(-RECENT_NOTES_LIMIT)
      .map(({ es, en }) => ({ ...(es !== undefined && { es }), ...(en !== undefined && { en }) })),
    ...(previous && {
      previous: {
        es: previous.es,
        en: previous.en,
        problems: previous.findings.map((f) => ({
          kind: f.kind,
          ...(f.language && { language: f.language }),
          ...(f.excerpt && { excerpt: f.excerpt }),
        })),
      },
    }),
  };
}

/** La verificación recibe solo la nota y la ficha (curador-editorial, «Validación», paso 3). */
export function verifyInput(notes: { es: string; en: string }, sheet: FactSheet) {
  return { notes: { es: notes.es, en: notes.en }, facts: factsForModel(sheet) };
}

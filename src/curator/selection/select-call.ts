/**
 * Pedido de selección al modelo: plantilla, esquema de salida y lectura defensiva de la respuesta.
 * La entrada es el contexto acotado del curador más la discografía ofrecida; nada de Spotify.
 */
import type { IsoDate } from '../../shared/dates.ts';
import type { CatalogOption, DatePicks, ModelPick } from './types.ts';

export const SELECT_PROMPT_VERSION = 'select-1';
/** Candidatas por fecha que se leen de la respuesta, en el orden del modelo. */
export const MAX_PICKS_PER_DATE = 5;

export const SELECT_INSTRUCTIONS = [
  'Sos el curador editorial de Daywave: una canción por día. Seguí la guía editorial del contexto.',
  'Para cada fecha proponé hasta 5 canciones en tu orden de preferencia, de tu conocimiento o de la discografía ofrecida.',
  'Jerarquía: afinidad con la identidad de Daywave, después reconocimiento relativo al artista, después calidad, después oportunidad.',
  'No elijas por popularidad absoluta: un clásico regional vale tanto como uno global, y el tema más conocido no es la opción por defecto ni queda descartado por serlo.',
  'Respetá las reglas duras del resumen; el sistema igual las verifica todas.',
  'En `artistic` explicá el valor artístico con tus palabras (puede ser solo artístico). No afirmes haber escuchado nada ni cites letras.',
  'Si no conocés bien una canción, `knowsSong: false` y decilo en `uncertainty`. Marcá `exploration` si sale del núcleo reconocido.',
  'Solo podés pedir la excepción E-1 nombrando una efeméride P1 verificada de la fecha que figure en el contexto.',
].join('\n');

export const SELECT_SCHEMA = {
  type: 'object',
  required: ['dates'],
  properties: {
    dates: {
      type: 'array',
      items: {
        type: 'object',
        required: ['date', 'picks'],
        properties: {
          date: { type: 'string' },
          picks: {
            type: 'array',
            maxItems: MAX_PICKS_PER_DATE,
            items: {
              type: 'object',
              required: ['title', 'artist', 'artistic', 'uncertainty', 'knowsSong', 'exploration'],
              properties: {
                title: { type: 'string' },
                artist: { type: 'string' },
                workId: { type: 'string' },
                artistic: { type: 'string' },
                uncertainty: { type: 'array', items: { type: 'string' } },
                knowsSong: { type: 'boolean' },
                exploration: { type: 'boolean' },
                ephemerisId: { type: 'string' },
                exception: { type: 'string', enum: ['E-1'] },
              },
            },
          },
        },
      },
    },
  },
} as const;

export interface SelectInput {
  /** Contexto acotado del curador (guía, reglas, ventana, efemérides, precedentes). */
  context: unknown;
  dates: IsoDate[];
  catalog: CatalogOption[];
}

export const selectInput = (input: SelectInput) => ({
  dates: input.dates,
  catalogOptions: input.catalog,
  context: input.context,
});

const text = (value: unknown, max = 600) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;

function pickOf(raw: unknown): ModelPick | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const title = text(r.title, 200);
  const artist = text(r.artist, 200);
  const artistic = text(r.artistic);
  if (!title || !artist || !artistic) return undefined;
  const uncertainty = Array.isArray(r.uncertainty)
    ? r.uncertainty.flatMap((u) => text(u, 300) ?? [])
    : [];
  const workId = text(r.workId, 64);
  const ephemerisId = text(r.ephemerisId, 64);
  return {
    title,
    artist,
    ...(workId && { workId }),
    artistic,
    uncertainty,
    // Sin respuesta clara, la valoración queda incierta (A-6), no se presume conocimiento.
    knowsSong: r.knowsSong === true,
    exploration: r.exploration === true,
    ...(ephemerisId && { ephemerisId }),
    ...(r.exception === 'E-1' && ephemerisId && { exception: 'E-1' as const }),
  };
}

/** Lee la respuesta: solo fechas pedidas, picks válidos y como máximo cinco por fecha. */
export function parseSelection(output: unknown, dates: readonly IsoDate[]): DatePicks[] {
  const wanted = new Set(dates);
  const byDate = new Map<IsoDate, ModelPick[]>(dates.map((d) => [d, []]));
  const list = (output as { dates?: unknown } | null)?.dates;
  if (Array.isArray(list)) {
    for (const raw of list) {
      const date = (raw as { date?: unknown } | null)?.date;
      const picks = (raw as { picks?: unknown } | null)?.picks;
      if (typeof date !== 'string' || !wanted.has(date) || !Array.isArray(picks)) continue;
      const current = byDate.get(date) ?? [];
      for (const pick of picks.map(pickOf)) {
        if (pick && current.length < MAX_PICKS_PER_DATE) current.push(pick);
      }
      byDate.set(date, current);
    }
  }
  return dates.map((date) => ({ date, picks: byDate.get(date) ?? [] }));
}

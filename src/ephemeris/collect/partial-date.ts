import { addDays, getEditorialDate, isIsoDate, type IsoDate } from '../../shared/dates.ts';

import type { Precision as DatePrecision } from '../model.ts';

/** Fecha con la precisión que dio la fuente: nunca se completa un mes o un día que falta. */
export interface PartialDate {
  year: number;
  month?: number;
  day?: number;
  precision: DatePrecision;
}

/** Horizonte de la recopilación mensual. */
export const HORIZON_DAYS = 90;

const GREGORIAN = 'http://www.wikidata.org/entity/Q1985727';
const WIKIDATA_PRECISION: Record<number, DatePrecision> = { 9: 'year', 10: 'month', 11: 'day' };

const pad = (value: number) => String(value).padStart(2, '0');

function build(year: number, month?: number, day?: number): PartialDate | undefined {
  if (!Number.isInteger(year) || year < 1) return undefined;
  if (month === undefined) return { year, precision: 'year' };
  if (month < 1 || month > 12) return undefined;
  if (day === undefined) return { year, month, precision: 'month' };
  const iso = `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}`;
  return isIsoDate(iso) ? { year, month, day, precision: 'day' } : undefined;
}

/** `YYYY`, `YYYY-MM` o `YYYY-MM-DD`, como las fechas de MusicBrainz. */
export function parsePartialDate(raw: string): PartialDate | undefined {
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(raw);
  if (!match) return undefined;
  const [, year, month, day] = match;
  const asNumber = (part: string | undefined) => (part === undefined ? undefined : Number(part));
  return build(Number(year), asNumber(month), asNumber(day));
}

/**
 * Valor de tiempo de Wikidata con su precisión (9 año, 10 mes, 11 día). El valor siempre trae mes
 * y día de relleno: solo cuenta lo que declara la precisión. Un calendario que no es el gregoriano
 * no se convierte en silencio.
 */
export function fromWikidataTime(
  value: string,
  precision: number,
  calendar: string = GREGORIAN,
): PartialDate | undefined {
  const level = WIKIDATA_PRECISION[precision];
  if (!level || calendar !== GREGORIAN) return undefined;
  const match = /^\+?(\d{4,})-(\d{2})-(\d{2})T/.exec(value);
  if (!match) return undefined;
  const [, year, month, day] = match.map(Number) as [number, number, number, number];
  if (level === 'year') return build(year);
  if (level === 'month') return build(year, month);
  return build(year, month, day);
}

export interface DateWindow {
  from: IsoDate;
  to: IsoDate;
}

/** Del día de la corrida (UTC) a 89 días después: 90 fechas. */
export const horizonWindow = (now: Date, days = HORIZON_DAYS): DateWindow => {
  const from = getEditorialDate(now);
  return { from, to: addDays(from, days - 1) };
};

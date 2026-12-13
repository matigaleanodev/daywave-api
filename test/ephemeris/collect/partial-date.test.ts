import { describe, expect, it } from 'vitest';
import {
  fromWikidataTime,
  horizonWindow,
  parsePartialDate,
} from '../../../src/ephemeris/collect/partial-date.ts';

describe('fechas parciales de MusicBrainz', () => {
  it('conserva la precisión que trae la fuente', () => {
    expect(parsePartialDate('1991-09-24')).toEqual({
      year: 1991,
      month: 9,
      day: 24,
      precision: 'day',
    });
    expect(parsePartialDate('1991-09')).toEqual({ year: 1991, month: 9, precision: 'month' });
    expect(parsePartialDate('1991')).toEqual({ year: 1991, precision: 'year' });
  });

  it('no inventa un día ni un mes que la fuente no da', () => {
    expect(parsePartialDate('1991')).not.toHaveProperty('day');
    expect(parsePartialDate('1991')).not.toHaveProperty('month');
  });

  it.each(['', '91', '1991-13', '1991-02-30', '1990-02-29', 'abc', '1991-9-1', '0000'])(
    'descarta una fecha inválida (%s)',
    (raw) => {
      expect(parsePartialDate(raw)).toBeUndefined();
    },
  );

  it('acepta el 29 de febrero de un año bisiesto', () => {
    expect(parsePartialDate('1992-02-29')).toMatchObject({ month: 2, day: 29 });
  });
});

describe('fechas de Wikidata', () => {
  it('usa la precisión declarada y no el relleno del valor', () => {
    expect(fromWikidataTime('+1991-01-01T00:00:00Z', 9)).toEqual({
      year: 1991,
      precision: 'year',
    });
    expect(fromWikidataTime('+1991-09-01T00:00:00Z', 10)).toEqual({
      year: 1991,
      month: 9,
      precision: 'month',
    });
    expect(fromWikidataTime('1991-09-24T00:00:00Z', 11)).toEqual({
      year: 1991,
      month: 9,
      day: 24,
      precision: 'day',
    });
  });

  it('una precisión más gruesa que el año no sirve como efeméride', () => {
    expect(fromWikidataTime('+1990-01-01T00:00:00Z', 8)).toBeUndefined();
  });

  it('una fecha de calendario juliano no se convierte sola', () => {
    expect(
      fromWikidataTime('+1880-05-12T00:00:00Z', 11, 'http://www.wikidata.org/entity/Q1985786'),
    ).toBeUndefined();
    expect(
      fromWikidataTime('+1980-05-12T00:00:00Z', 11, 'http://www.wikidata.org/entity/Q1985727'),
    ).toMatchObject({ day: 12 });
  });

  it('descarta años negativos y valores mal formados', () => {
    expect(fromWikidataTime('-0500-01-01T00:00:00Z', 9)).toBeUndefined();
    expect(fromWikidataTime('ayer', 11)).toBeUndefined();
  });
});

describe('horizonte de la recopilación', () => {
  it('son 90 fechas desde el día de la corrida, cruzando el cambio de año', () => {
    expect(horizonWindow(new Date('2026-12-13T15:00:00Z'))).toEqual({
      from: '2026-12-13',
      to: '2027-03-12',
    });
  });

  it('en un año bisiesto el 29 de febrero cuenta como una fecha más', () => {
    expect(horizonWindow(new Date('2027-12-15T00:00:00Z'))).toEqual({
      from: '2027-12-15',
      to: '2028-03-13',
    });
  });
});

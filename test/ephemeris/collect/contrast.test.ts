import { describe, expect, it } from 'vitest';
import type { WikidataDatedStatement } from '../../../src/catalog/sources/wikidata.ts';
import { contrastSources } from '../../../src/ephemeris/collect/contrast.ts';
import { MB_PERSON, MB_RELEASE_GROUP } from './fixtures/source-fakes.ts';

const AT = '2026-12-13T12:00:00.000Z';
const REFERENCED = [{ statedIn: 'Q36578' }];

const statement = (
  time: string,
  precision: number,
  overrides: Partial<WikidataDatedStatement> = {},
): WikidataDatedStatement => ({
  item: 'Q100',
  property: 'P569',
  statement: `Q100-${time}`,
  time,
  precision,
  rank: 'normal',
  references: REFERENCED,
  ...overrides,
});

const birth = (
  mbDate: string | undefined,
  statements: WikidataDatedStatement[],
  items = ['Q100'],
) =>
  contrastSources({
    kind: 'birth',
    musicbrainz: { kind: 'artist', mbid: MB_PERSON, date: mbDate, retrievedAt: AT },
    wikidata: { items, statements, retrievedAt: AT },
  });

describe('contraste entre MusicBrainz y Wikidata', () => {
  it('coinciden al día y Wikidata cita una fuente propia: acuerdo', () => {
    const result = birth('1962-03-12', [statement('+1962-03-12T00:00:00Z', 11)]);
    expect(result.assessment).toEqual({ outcome: 'agree', reasons: [] });
    expect(result.value).toEqual({ year: 1962, month: 3, day: 12, precision: 'day' });
    expect(result.sources).toEqual([
      expect.objectContaining({
        provider: 'musicbrainz',
        reference: `https://musicbrainz.org/artist/${MB_PERSON}`,
        publisher: 'musicbrainz.org',
        aspect: 'event',
        value: { year: 1962, month: 3, day: 12, precision: 'day' },
        retrievedAt: AT,
      }),
      expect.objectContaining({
        provider: 'wikidata',
        reference: 'https://www.wikidata.org/wiki/Q100#P569',
        publisher: 'wikidata.org',
        referenced: true,
      }),
    ]);
  });

  it('discrepancia de día: no se elige sola', () => {
    const result = birth('1962-03-12', [statement('+1962-03-13T00:00:00Z', 11)]);
    expect(result.assessment.outcome).toBe('disagree');
    expect(result.assessment.reasons).toContain('sources-disagree');
  });

  it('falta una fuente: insuficiente, con el valor que sí hay', () => {
    const result = birth('1962-03-12', []);
    expect(result.assessment).toEqual({ outcome: 'insufficient', reasons: ['missing-source'] });
    expect(result.value).toMatchObject({ day: 12 });
    expect(result.sources).toHaveLength(1);
  });

  it('una fecha incompleta no se completa ni se verifica', () => {
    const result = birth('1962', [statement('+1962-01-01T00:00:00Z', 9)]);
    expect(result.value).toEqual({ year: 1962, precision: 'year' });
    expect(result.assessment).toEqual({ outcome: 'insufficient', reasons: ['incomplete-date'] });
  });

  it('el día de una sola fuente no alcanza aunque el año coincida', () => {
    const result = birth('1962-03-12', [statement('+1962-01-01T00:00:00Z', 9)]);
    expect(result.value).toEqual({ year: 1962, month: 3, day: 12, precision: 'day' });
    expect(result.assessment).toEqual({ outcome: 'insufficient', reasons: ['incomplete-date'] });
  });

  it('años distintos con una fecha incompleta siguen siendo discrepancia', () => {
    expect(birth('1962-03-12', [statement('+1963-01-01T00:00:00Z', 9)]).assessment.outcome).toBe(
      'disagree',
    );
  });

  it('sin referencias en Wikidata la independencia no se puede comprobar', () => {
    const result = birth('1962-03-12', [
      statement('+1962-03-12T00:00:00Z', 11, { references: [] }),
    ]);
    expect(result.assessment).toEqual({
      outcome: 'insufficient',
      reasons: ['independence-unknown'],
    });
    expect(result.sources[1]).toMatchObject({ referenced: false });
  });

  it('Wikidata citando a MusicBrainz no es una fuente independiente', () => {
    for (const references of [
      [{ statedIn: 'Q14005' }],
      [{ url: `https://musicbrainz.org/artist/${MB_PERSON}` }],
    ]) {
      const result = birth('1962-03-12', [statement('+1962-03-12T00:00:00Z', 11, { references })]);
      expect(result.assessment).toEqual({ outcome: 'insufficient', reasons: ['not-independent'] });
    }
  });

  it('dos ítems con el mismo MBID: identidad ambigua, nunca se elige por nombre', () => {
    const result = birth('1962-03-12', [statement('+1962-03-12T00:00:00Z', 11)], ['Q100', 'Q200']);
    expect(result.assessment.outcome).toBe('insufficient');
    expect(result.assessment.reasons).toContain('ambiguous-entity');
  });

  it('valores distintos dentro de Wikidata: discrepancia', () => {
    const result = birth('1962-03-12', [
      statement('+1962-03-12T00:00:00Z', 11),
      statement('+1961-03-12T00:00:00Z', 11, { statement: 'otra' }),
    ]);
    expect(result.assessment.reasons).toContain('sources-disagree');
  });

  it('una declaración preferida manda sobre las normales', () => {
    const result = birth('1962-03-12', [
      statement('+1962-03-12T00:00:00Z', 11, { rank: 'preferred' }),
      statement('+1961-03-12T00:00:00Z', 11, { statement: 'otra' }),
    ]);
    expect(result.assessment.outcome).toBe('agree');
  });

  it('una declaración redundante de solo año no tapa la que coincide al día', () => {
    const result = birth('1962-03-12', [
      statement('+1962-00-00T00:00:00Z', 9, { statement: 'anio' }),
      statement('+1962-03-12T00:00:00Z', 11),
    ]);
    expect(result.assessment).toEqual({ outcome: 'agree', reasons: [] });
    expect(result.value).toEqual({ year: 1962, month: 3, day: 12, precision: 'day' });
  });

  it('con una declaración de solo año, dos días distintos siguen siendo discrepancia', () => {
    const result = birth('1962-03-12', [
      statement('+1962-00-00T00:00:00Z', 9, { statement: 'anio' }),
      statement('+1962-03-12T00:00:00Z', 11),
      statement('+1962-04-01T00:00:00Z', 11, { statement: 'otra' }),
    ]);
    expect(result.assessment.reasons).toContain('sources-disagree');
  });

  it('un calendario juliano no se convierte: queda incompleta', () => {
    const result = birth('1962-03-12', [
      statement('+1962-02-27T00:00:00Z', 11, {
        calendar: 'http://www.wikidata.org/entity/Q1985786',
      }),
    ]);
    expect(result.assessment.outcome).toBe('insufficient');
    expect(result.assessment.reasons).toContain('incomplete-date');
  });

  it('una muerte queda marcada como fecha de memoria aunque las fuentes coincidan', () => {
    const result = contrastSources({
      kind: 'death',
      musicbrainz: { kind: 'artist', mbid: MB_PERSON, date: '2011-07-23', retrievedAt: AT },
      wikidata: {
        items: ['Q100'],
        statements: [statement('+2011-07-23T00:00:00Z', 11, { property: 'P570' })],
        retrievedAt: AT,
      },
    });
    expect(result.assessment).toEqual({ outcome: 'agree', reasons: ['mourning'] });
    expect(result.sources[1]).toMatchObject({
      reference: 'https://www.wikidata.org/wiki/Q100#P570',
    });
  });

  describe('lanzamientos', () => {
    const album = (mbDate: string, statements: WikidataDatedStatement[]) =>
      contrastSources({
        kind: 'album-anniversary',
        musicbrainz: {
          kind: 'release-group',
          mbid: MB_RELEASE_GROUP,
          date: mbDate,
          retrievedAt: AT,
        },
        wikidata: { items: ['Q7'], statements, retrievedAt: AT },
      });
    const release = (time: string, overrides: Partial<WikidataDatedStatement> = {}) =>
      statement(time, 11, { item: 'Q7', property: 'P577', ...overrides });

    it('se compara con la publicación más antigua, no con una reedición', () => {
      const result = album('1991-09-24', [
        release('+1991-09-24T00:00:00Z'),
        release('+2011-09-19T00:00:00Z', { statement: 'reed' }),
      ]);
      expect(result.assessment.outcome).toBe('agree');
      expect(result.sources[0]).toMatchObject({
        aspect: 'original-release',
        reference: `https://musicbrainz.org/release-group/${MB_RELEASE_GROUP}`,
      });
    });

    it('un año redundante no tapa la publicación original al día', () => {
      const result = album('1991-09-24', [
        release('+1991-00-00T00:00:00Z', { precision: 9, statement: 'anio' }),
        release('+1991-09-24T00:00:00Z'),
        release('+1991-11-02T00:00:00Z', { statement: 'uk', place: 'Q145' }),
      ]);
      expect(result.assessment.outcome).toBe('agree');
      expect(result.sources).toContainEqual(
        expect.objectContaining({
          provider: 'wikidata',
          aspect: 'original-release',
          value: { year: 1991, month: 9, day: 24, precision: 'day' },
        }),
      );
    });

    it('la publicación más antigua cuenta como original aunque tenga país', () => {
      const result = album('1991-09-24', [release('+1991-09-24T00:00:00Z', { place: 'Q30' })]);
      expect(result.assessment.outcome).toBe('agree');
      expect(result.sources[1]).toMatchObject({ aspect: 'original-release' });
    });

    it('si MusicBrainz coincide con un lanzamiento en otro país y no con el primero, discrepancia', () => {
      const result = album('1991-10-01', [
        release('+1991-09-24T00:00:00Z', { place: 'Q30' }),
        release('+1991-10-01T00:00:00Z', { statement: 'uk', place: 'Q145' }),
      ]);
      expect(result.assessment.outcome).toBe('disagree');
      expect(result.sources).toContainEqual(
        expect.objectContaining({ provider: 'wikidata', aspect: 'country-release' }),
      );
    });
  });
});

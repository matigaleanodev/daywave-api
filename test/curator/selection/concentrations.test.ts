/** J-4: el bloque señala concentraciones de artista y época sin cuotas; país «sin dato». */
import { describe, expect, it } from 'vitest';
import { blockReport } from '../../../src/curator/selection/concentrations.ts';
import type { Choice, DateSelection } from '../../../src/curator/selection/types.ts';

const day = (n: number, artist: string, year: number, exploration = false): DateSelection =>
  ({
    date: `2027-02-${String(n).padStart(2, '0')}`,
    status: 'selected',
    alternatives: [],
    chosen: {
      artist,
      rationale: { exploration },
      assessment: { candidate: { year } },
    } as unknown as Choice,
  }) as DateSelection;

describe('concentraciones del bloque (J-4)', () => {
  it('señala artista, década y siglo; el país queda sin dato; no cambia ninguna elección', () => {
    const selections = [
      day(1, 'A', 1991),
      day(2, 'B', 1994),
      day(3, 'C', 1997),
      day(4, 'A', 1999),
      day(5, 'D', 1985),
      day(6, 'E', 1993),
      day(7, 'F', 1972),
    ];
    const report = blockReport(selections);
    expect(report.total).toBe(7);
    expect(report.concentrations).toEqual(
      expect.arrayContaining([
        { dimension: 'artist', value: 'A', count: 2, total: 7 },
        { dimension: 'decade', value: '1990s', count: 5, total: 7 },
        { dimension: 'century', value: 'siglo XX', count: 7, total: 7 },
      ]),
    );
    expect(report.unknown).toEqual(['country']);
    expect(selections.every((s) => s.status === 'selected')).toBe(true);
  });

  it('un bloque diverso no señala nada; pocos días no alcanzan para hablar de épocas', () => {
    const diverse = [1965, 1978, 1983, 1996, 2004, 2012].map((y, i) => day(i + 1, `X${i}`, y));
    expect(blockReport(diverse).concentrations).toEqual([]);
    expect(blockReport([day(1, 'A', 1991), day(2, 'B', 1992)]).concentrations).toEqual([]);
  });

  it('la exploración por encima del 10 % es un aviso (F-7)', () => {
    const block = [day(1, 'A', 1990, true), ...[2, 3, 4, 5].map((n) => day(n, `B${n}`, 1990))];
    expect(blockReport(block).exploration).toEqual({ count: 1, share: 0.2, overLimit: true });
    const ten = [
      day(1, 'A', 1990, true),
      ...[2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => day(n, `B${n}`, 1990)),
    ];
    expect(blockReport(ten).exploration.overLimit).toBe(false);
  });
});

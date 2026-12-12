import { describe, expect, it } from 'vitest';
import type { ImportRow, LinkFile } from '../../src/catalog/import.ts';
import { rowState } from '../../src/catalog/report.ts';
import type { CaseCategory, ReviewCase, Work } from '../../src/catalog/types.ts';

const ROW = { recordingId: 'rec', failures: [] } as unknown as ImportRow;
const LINKS = { rec: { verdict: 'verified' } } as unknown as LinkFile;
const work = (...categories: CaseCategory[]) =>
  ({
    preferredRecordingId: 'rec',
    cases: categories.map(
      (category) => ({ category, field: 'x', kind: 'missing' }) as unknown as ReviewCase,
    ),
  }) as unknown as Work;

describe('estado de una canción', () => {
  it('lo complementario y las caídas de Wikidata o ListenBrainz no bloquean', () => {
    const row = { ...ROW, failures: [{ source: 'wikidata' as const, step: 'song', error: '503' }] };
    expect(rowState(work('complementary', 'complementary'), row, LINKS)).toBe('resolved');
  });

  it('falta un dato necesario: pendiente; hay que decidir: ambigua', () => {
    expect(rowState(work('identification'), ROW, LINKS)).toBe('pending');
    expect(rowState(work('discrepancy', 'identification'), ROW, LINKS)).toBe('ambiguous');
  });
});

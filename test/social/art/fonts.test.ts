import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cmapCoverage, FONT_FILES, SOCIAL_FONTS_DIR } from '../../../src/social/art/fonts.ts';

const load = (family: string) => readFileSync(`${SOCIAL_FONTS_DIR}/${family}.ttf`);

describe('cmapCoverage', () => {
  it('lee los caracteres cubiertos por la fuente', () => {
    const newsreader = cmapCoverage(load('NR520'));
    expect(newsreader.has('a'.codePointAt(0)!)).toBe(true);
    expect(newsreader.has('ř'.codePointAt(0)!)).toBe(true);
    expect(newsreader.has('ệ'.codePointAt(0)!)).toBe(true);
    expect(newsreader.has('Ж'.codePointAt(0)!)).toBe(false);
    expect(newsreader.has('真'.codePointAt(0)!)).toBe(false);
  });

  it('Source Sans 3 cubre griego y cirílico', () => {
    const sans = cmapCoverage(load('SS650'));
    expect(sans.has('Ж'.codePointAt(0)!)).toBe(true);
    expect(sans.has('λ'.codePointAt(0)!)).toBe(true);
    expect(sans.has('真'.codePointAt(0)!)).toBe(false);
  });

  it('rechaza datos que no son una fuente', () => {
    expect(() => cmapCoverage(new Uint8Array(12))).toThrow();
  });

  it('empaqueta todas las familias que usa el arte', () => {
    expect(FONT_FILES).toEqual(['NR520', 'NR600', 'SS400', 'SS600', 'SS650', 'SS700']);
    for (const family of FONT_FILES) expect(load(family).byteLength).toBeGreaterThan(1000);
  });
});

import { describe, expect, it } from 'vitest';
import { wrapText } from '../../../src/social/art/layout.ts';

// Cada carácter mide medio cuerpo: así los anchos se calculan a mano.
const measure = (text: string, _family: string, size: number) => text.length * size * 0.5;

describe('wrapText', () => {
  it('reparte las palabras en líneas que entran en el ancho', () => {
    expect(wrapText('Under the Bridge', { width: 50, family: 'NR520', size: 10, measure })).toEqual(
      ['Under the', 'Bridge'],
    );
  });

  it('un texto corto queda en una línea', () => {
    expect(wrapText('Houdini', { width: 100, family: 'NR520', size: 10, measure })).toEqual([
      'Houdini',
    ]);
  });

  it('parte una palabra que no entra en ninguna línea, como overflow-wrap:anywhere', () => {
    expect(
      wrapText('Supercalifragilistic', { width: 50, family: 'NR520', size: 10, measure }),
    ).toEqual(['Supercalif', 'ragilistic']);
  });

  it('respeta los espacios internos sin duplicarlos', () => {
    expect(wrapText('  a   b  ', { width: 100, family: 'NR520', size: 10, measure })).toEqual([
      'a b',
    ]);
  });
});

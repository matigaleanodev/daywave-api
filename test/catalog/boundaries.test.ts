import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const directory = fileURLToPath(new URL('../../src/catalog/', import.meta.url));

describe('límites del catálogo', () => {
  it('no depende de Spotify, de la selección ni de la publicación', () => {
    const files = readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter(
      // El CLI compone las piezas: es el único que conoce el proveedor de enlaces.
      (file) => file.endsWith('.ts') && file !== 'cli.ts',
    );
    for (const file of files) {
      const imports = readFileSync(`${directory}${file}`, 'utf8')
        .split('\n')
        .filter((line) => /from '|import\(/.test(line));
      expect(imports.join('\n'), file).not.toMatch(
        /\/(spotify|music-selection|playlist|x-posts|tracks|jobs|api)\//,
      );
    }
  });
});

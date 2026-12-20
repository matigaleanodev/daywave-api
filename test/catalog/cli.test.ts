import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCatalogCli } from '../../src/catalog/cli.ts';
import { parseImportFile } from '../../src/catalog/import.ts';
import type { LinkProvider } from '../../src/links/link-provider.ts';
import { fakeSources, SONG } from '../support/catalog-fakes.ts';

let dir: string;
let file: string;
const lines: string[] = [];
let linkCalls = 0;
const links: LinkProvider = {
  isrcSupport: () => ({ seen: 1, withIsrc: 1 }),
  resolve: async () => {
    linkCalls += 1;
    return {
      verdict: 'verified',
      trackId: 'x'.repeat(22),
      url: `https://open.spotify.com/track/${'x'.repeat(22)}`,
      reasons: [],
      checkedAt: '2027-01-01T00:00:00.000Z',
    };
  },
};
const run = (...argv: string[]) =>
  runCatalogCli([...argv, `--dir=${dir}`], {
    env: {},
    log: (line) => lines.push(line),
    sources: fakeSources([SONG]),
    links,
  });
const store = () => readFile(path.join(dir, 'catalog.json'), 'utf8');

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'catalog-cli-'));
  file = path.join(dir, 'programacion.json');
  await writeFile(
    file,
    JSON.stringify({
      editions: [{ date: '2027-01-01', title: 'Faro Azul', artist: 'Los Inventados' }],
      reserve: [{ title: 'No Existe', artist: 'Nadie', album: 'Ninguno', originalYear: 2000 }],
    }),
  );
});
afterAll(() => rm(dir, { recursive: true, force: true }));

describe('CLI del catálogo', () => {
  it('sin --write no guarda nada', async () => {
    expect(await run('add', '--title=Faro Azul', '--artist=Los Inventados')).toBe(0);
    await expect(store()).rejects.toThrow();
    expect(lines.at(-1)).toContain('dry-run');
  });

  it('importa, informa lo pendiente y repetir no cambia nada', async () => {
    await run('import', 'resolve', `--file=${file}`, '--spotify', '--write');
    const first = await store();
    const callsAfterFirst = linkCalls;
    await run('import', 'resolve', `--file=${file}`, '--spotify', '--write');
    expect(await store()).toBe(first);
    // El enlace verificado no se vuelve a buscar.
    expect(linkCalls).toBe(callsAfterFirst);
    expect(first.toLowerCase()).not.toContain('spotify');
    // El archivo de enlaces guarda solo veredicto, método, motivos y fecha.
    const linkFile = await readFile(path.join(dir, 'spotify-links.json'), 'utf8');
    expect(linkFile).toContain('"verified"');
    expect(linkFile).not.toMatch(/x{22}|open\.spotify\.com|"trackId"|"url"/);

    lines.length = 0;
    await run('import', 'report');
    const report = lines.join('\n');
    expect(report).toContain('- Canciones: 2');
    expect(report).toContain('- Resueltas completamente: 1');
    expect(report).toContain('Artista no encontrado');
    expect(report).toContain('unchanged 2');
    expect(report).not.toMatch(/x{22}|open\.spotify\.com/);
  });

  it('un archivo de enlaces anterior se lee sin sus IDs y, al reescribirse, sale sin ellos', async () => {
    const linkPath = path.join(dir, 'spotify-links.json');
    const current = JSON.parse(await readFile(linkPath, 'utf8')) as Record<string, object>;
    const legacy = Object.fromEntries(
      Object.entries(current).map(([key, value]) => [
        key,
        {
          ...value,
          verdict: 'review',
          trackId: 'y'.repeat(22),
          url: 'https://open.spotify.com/track/legacy',
        },
      ]),
    );
    await writeFile(linkPath, JSON.stringify(legacy));
    lines.length = 0;
    await run('import', 'report');
    expect(lines.join('\n')).not.toMatch(/y{22}|open\.spotify\.com/);
    await run('import', 'resolve', `--file=${file}`, '--spotify', '--write');
    expect(await readFile(linkPath, 'utf8')).not.toMatch(
      /y{22}|x{22}|open\.spotify\.com|"trackId"|"url"/,
    );
  });

  it('muestra y corrige una obra', async () => {
    lines.length = 0;
    await run('show', '--title=Faro Azul', '--artist=Los Inventados');
    const id = lines[0]!.split(' ')[0]!;
    await run(
      'correct',
      id,
      '--field=album',
      '--value=Otro',
      '--source=vinilo',
      '--reason=x',
      '--write',
    );
    lines.length = 0;
    await run('show', id);
    expect(lines.join('\n')).toContain('álbum Otro (editorial)');
  });

  it('errores comprensibles', async () => {
    await expect(run('show', 'wrk_nada')).rejects.toThrow('Obra no encontrada');
    await expect(run('correct', 'x', '--reason=y', '--field=pais')).rejects.toThrow('--field debe');
    await expect(run('import', 'resolve')).rejects.toThrow('Falta --file');
  });

  it('rechaza un archivo sin canciones o con filas incompletas', () => {
    expect(() => parseImportFile({})).toThrow('no tiene canciones');
    expect(() => parseImportFile([{ title: 'x' }])).toThrow('faltan título o artista');
  });
});

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCatalogCli } from '../../src/catalog/cli.ts';
import { runEditorialCli } from '../../src/editorial/cli.ts';
import { BEFORE_LAUNCH, catalogSnapshot, NOTES, spotify, work } from '../support/editorial.ts';

let dir: string;
let lines: string[];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'editorial-'));
  await writeFile(
    path.join(dir, 'catalog.json'),
    JSON.stringify(catalogSnapshot([work(1), work(2)])),
  );
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function run(...argv: string[]) {
  lines = [];
  return runEditorialCli([...argv, '--local', `--dir=${dir}`], {
    env: {},
    log: (line) => lines.push(line),
    now: () => BEFORE_LAUNCH,
  });
}
const output = () => lines.join('\n');
const projected = async () =>
  (JSON.parse((await saved()) || '[]') as { pk: string }[]).filter((i) => i.pk === 'TRACK').length;
const saved = () => readFile(path.join(dir, 'editorial.json'), 'utf8').catch(() => '');

async function propose(n: number) {
  expect(
    await run(
      'propose',
      `--work=wrk_${n}`,
      `--notes-es=${NOTES.es}`,
      `--notes-en=${NOTES.en}`,
      '--write',
      '--json',
    ),
  ).toBe(0);
  return (JSON.parse(output()) as { data: { id: string } }).data.id;
}

describe('órdenes editoriales', () => {
  it('recorre propuesta, aprobación, enlace, asignación, fijado, veto e historial', async () => {
    const id = await propose(1);
    expect(await run('approve', id, '--write')).toBe(0);
    expect(
      await run(
        'link',
        'rec_1',
        `--spotify=https://open.spotify.com/track/${spotify(1)}`,
        '--write',
      ),
    ).toBe(0);
    expect(await run('assign', '2027-02-01', id, '--write')).toBe(0);
    expect(output()).toContain('en la proyección pública');
    expect(await run('pin', '2027-02-01', '--write')).toBe(0);
    expect(await run('postpone', '2027-02-01', '--reason=cambio', '--write')).toBe(2);
    expect(output()).toContain('PINNED');
    expect(await run('unpin', '2027-02-01', '--write')).toBe(0);
    expect(await run('veto', 'work', 'wrk_1', '--reason=no va', '--write')).toBe(0);
    expect(await run('assign', '2027-03-01', id, '--write')).toBe(2);
    expect(output()).toContain('bloqueo D-10 [veto-work]');
    expect(await run('unveto', 'work', 'wrk_1', '--reason=revisado', '--write')).toBe(0);
    expect(await run('show', id)).toBe(0);
    expect(await run('calendar', '--from=2027-02-01', '--to=2027-02-28')).toBe(0);
    expect(await run('why', '2027-02-01')).toBe(0);
    expect(await run('entries')).toBe(0);
    expect(await run('history', '--work=wrk_1')).toBe(0);
    expect(output()).toContain('veto-revoked');
  });

  it('sin --write no guarda nada', async () => {
    expect(await run('propose', '--work=wrk_1')).toBe(0);
    expect(output()).toContain('dry-run');
    expect(await saved()).toBe('');
  });

  it('muestra los conflictos de concurrencia y las excepciones usadas', async () => {
    const first = await propose(1);
    expect(await run('revise', first, '--rationale=otra', '--write')).toBe(0);
    expect(await run('approve', first, '--expected-revision=1', '--write')).toBe(3);
    expect(output()).toContain('VERSION_CONFLICT');
    expect(await run('approve', first, '--write')).toBe(0);
    await run(
      'assign',
      '2027-02-01',
      first,
      '--exception=E-3',
      '--exception-reason=decisión',
      '--write',
    );
    expect(output()).not.toContain('excepción D-2');
  });

  it.each([
    [['assign']],
    [['postpone', '2027-02-01']],
    [['veto', 'album', 'x']],
    [['nada']],
    [['show', 'no-existe']],
  ])('%j termina con error de uso', async (argv) => {
    expect(await run(...argv)).toBe(1);
  });

  it('fuera de --local exige un destino explícito', async () => {
    const log: string[] = [];
    expect(await runEditorialCli(['entries'], { env: {}, log: (l) => log.push(l) })).toBe(1);
    expect(log.join()).toContain('AWS_PROFILE');
    expect(await runEditorialCli([], { env: {}, log: (l) => log.push(l) })).toBe(0);
  });

  it('corregir el catálogo local reproyecta lo programado', async () => {
    const id = await propose(1);
    await run('approve', id, '--write');
    await run('link', 'rec_1', `--spotify=${spotify(1)}`, '--write');
    await run('assign', '2027-02-01', id, '--write');
    expect(await projected()).toBe(1);
    const log: string[] = [];
    await runCatalogCli(
      [
        'correct',
        'wrk_1',
        '--field=genre',
        '--value=rejected',
        '--source=prueba',
        '--reason=corrección',
        '--write',
        `--dir=${dir}`,
      ],
      { env: {}, log: (l) => log.push(l) },
    );
    expect(log.join()).toContain('fuera de la proyección');
    expect(await projected()).toBe(0);
    expect(await run('revalidate', '--write')).toBe(0);
  });

  it('el catálogo local tampoco retira obras con referencias editoriales', async () => {
    await propose(1);
    await expect(
      runCatalogCli(
        ['correct', 'wrk_1', '--merge-into=wrk_2', '--reason=iguales', '--write', `--dir=${dir}`],
        { env: {}, log: () => {} },
      ),
    ).rejects.toThrow('referencias editoriales');
  });
});

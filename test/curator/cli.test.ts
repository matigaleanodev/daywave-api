import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCuratorCli } from '../../src/curator/cli.ts';
import { catalogSnapshot, work } from '../support/editorial.ts';
import { fakeNotes, fakeSelector, GUIDE_MD } from '../support/curator.ts';

const NOW = new Date('2027-01-05T12:00:00Z');
let dir: string;
let lines: string[];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'curator-'));
  await writeFile(
    path.join(dir, 'catalog.json'),
    JSON.stringify(catalogSnapshot(Array.from({ length: 8 }, (_, i) => work(i + 1)))),
  );
  await writeFile(path.join(dir, 'guia.md'), GUIDE_MD);
  await writeFile(path.join(dir, 'modelo.json'), JSON.stringify({ select: [{ ok: true }] }));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function run(...argv: string[]) {
  lines = [];
  return runCuratorCli([...argv, '--local', `--dir=${dir}`], {
    env: {},
    log: (line) => lines.push(line),
    now: () => NOW,
    stages: () => ({ selector: fakeSelector({}), notes: fakeNotes() }),
  });
}
const output = () => lines.join('\n');
const saved = () => readFile(path.join(dir, 'editorial.json'), 'utf8').catch(() => '');

describe('curator command', () => {
  it('prints the usage', async () => {
    lines = [];
    expect(await runCuratorCli(['help'], { env: {}, log: (l) => lines.push(l) })).toBe(0);
    expect(output()).toContain('shadow --from=F --to=F');
  });

  it('needs an explicit backend', async () => {
    lines = [];
    expect(await runCuratorCli(['runs'], { env: {}, log: (l) => lines.push(l) })).toBe(2);
  });

  it('publishes the guide only with --write', async () => {
    const file = path.join(dir, 'guia.md');
    expect(await run('guide', 'publish', `--file=${file}`, '--reason=primera')).toBe(0);
    expect(output()).toContain('dry-run: se publicaría v1');
    expect(await saved()).toBe('');
    expect(await run('guide', 'publish', `--file=${file}`, '--reason=primera', '--write')).toBe(0);
    expect(output()).toContain('publicada v1');
    expect(await run('guide', 'show')).toBe(0);
    expect(output()).toContain('guía v1');
    expect(await run('guide', 'publish', `--file=${file}`, '--reason=otra', '--write')).toBe(0);
    expect(output()).toContain('sin cambios');
  });

  it('refuses a shadow run without a model', async () => {
    expect(await run('shadow', '--from=2027-02-10', '--to=2027-02-11')).toBe(2);
    expect(output()).toContain('Falta el modelo');
  });

  it('runs in shadow as a dry run, then records and lists it', async () => {
    const guideFile = `--guide-file=${path.join(dir, 'guia.md')}`;
    const modelFile = `--model-file=${path.join(dir, 'modelo.json')}`;
    expect(await run('shadow', '--from=2027-02-10', '--to=2027-02-11', guideFile, modelFile)).toBe(
      0,
    );
    expect(output()).toContain('dry-run: no se guardó nada');
    expect(await saved()).toBe('');

    expect(
      await run(
        'shadow',
        '--from=2027-02-10',
        '--to=2027-02-11',
        '--run=ensayo-1',
        guideFile,
        modelFile,
        '--write',
      ),
    ).toBe(0);
    expect(output()).toContain('corrida registrada en SHADOW');
    const items = JSON.parse(await saved()) as { pk: string }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.pk.startsWith('SHADOW#'))).toBe(true);

    expect(await run('runs')).toBe(0);
    expect(output()).toContain('ensayo-1');
    expect(await run('run', 'ensayo-1')).toBe(0);
    expect(output()).toContain('2027-02-11');
    expect(await run('proposals', '2027-02-10', '--json')).toBe(0);
    expect(JSON.parse(output())).toHaveLength(1);

    expect(
      await run(
        'shadow',
        '--from=2027-02-10',
        '--to=2027-02-11',
        '--run=ensayo-1',
        guideFile,
        modelFile,
        '--write',
      ),
    ).toBe(0);
    expect(output()).toContain('sin llamar al modelo');
    expect(
      await run(
        'shadow',
        '--from=2027-02-10',
        '--to=2027-02-10',
        '--run=ensayo-1',
        guideFile,
        modelFile,
        '--write',
      ),
    ).toBe(2);
  });

  it('keeps rehearsals out of the real table', async () => {
    lines = [];
    const code = await runCuratorCli(
      [
        'shadow',
        '--from=2027-02-10',
        '--to=2027-02-11',
        `--model-file=${path.join(dir, 'modelo.json')}`,
        '--write',
      ],
      {
        env: { AWS_PROFILE: 'daywave' },
        log: (line) => lines.push(line),
        backend: () => Promise.reject(new Error('no debería conectarse')),
      },
    );
    expect(code).toBe(2);
    expect(output()).toContain('solo con --local o --dynamodb-endpoint');
  });

  it('validates dates', async () => {
    expect(await run('proposals', '10-02-2027')).toBe(2);
    expect(await run('shadow', '--from=2027-02-12', '--to=2027-02-10', '--model-file=x')).toBe(2);
  });
});

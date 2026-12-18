import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCuratorCli } from '../../../src/curator/cli.ts';
import { catalogSnapshot, work } from '../../support/editorial.ts';
import { fakeNotes, fakeSelector, GUIDE_MD } from '../../support/curator.ts';

const NOW = new Date('2027-01-05T12:00:00Z');
let dir: string;
let lines: string[];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'curator-eval-'));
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
const items = async () =>
  JSON.parse(await readFile(path.join(dir, 'editorial.json'), 'utf8')) as { pk: string }[];

async function shadowRun() {
  expect(
    await run(
      'shadow',
      '--from=2027-02-10',
      '--to=2027-02-11',
      '--run=ensayo-1',
      `--guide-file=${path.join(dir, 'guia.md')}`,
      `--model-file=${path.join(dir, 'modelo.json')}`,
      '--write',
    ),
  ).toBe(0);
}

describe('curator review and report', () => {
  it('lists both orders in the usage', async () => {
    lines = [];
    expect(await runCuratorCli(['help'], { env: {}, log: (l) => lines.push(l) })).toBe(0);
    expect(output()).toContain('review <fecha> --run=R --decision=');
    expect(output()).toContain('report --from=F --to=F');
  });

  it('records a review only with --write and only under SHADOW#', async () => {
    await shadowRun();
    const before = (await items()).length;
    const review = ['review', '2027-02-10', '--run=ensayo-1', '--decision=approve'];
    expect(await run(...review, '--reason=encaja', '--surprise', '--taste=like')).toBe(0);
    expect(output()).toContain('dry-run');
    expect((await items()).length).toBe(before);

    expect(await run(...review, '--reason=encaja', '--fit=compatible', '--write')).toBe(0);
    expect(output()).toContain('revisión registrada en SHADOW');
    const after = await items();
    expect(after.length).toBe(before + 1);
    expect(after.every((i) => i.pk.startsWith('SHADOW#'))).toBe(true);
  });

  it('rejects invalid reviews and unknown proposals', async () => {
    await shadowRun();
    const base = ['review', '2027-02-10', '--run=ensayo-1', '--reason=x'];
    expect(await run(...base)).toBe(2);
    expect(output()).toContain('Falta --decision');
    expect(await run(...base, '--decision=publish')).toBe(2);
    expect(await run(...base, '--decision=reject', '--missed-rule=F-1')).toBe(2);
    expect(await run(...base, '--decision=reject', '--notes-score=9')).toBe(2);
    expect(
      await run('review', '2027-02-10', '--run=otra', '--decision=reject', '--reason=x', '--write'),
    ).toBe(2);
  });

  it('reports the window without activating anything', async () => {
    await shadowRun();
    expect(
      await run(
        'review',
        '2027-02-10',
        '--run=ensayo-1',
        '--decision=reject',
        '--reason=dato falso',
        '--false-claim=año de edición',
        '--write',
      ),
    ).toBe(0);
    const before = await items();
    expect(await run('report', '--from=2027-02-10', '--to=2027-02-11')).toBe(0);
    expect(output()).toContain('Autorización explícita de Mati: pendiente');
    expect(await items()).toEqual(before);

    expect(await run('report', '--from=2027-02-10', '--to=2027-02-11', '--json')).toBe(0);
    const report = JSON.parse(output()) as {
      readyForAuthorization: boolean;
      runs: { rehearsals: string[] };
      facts: { confirmedFalse: number };
    };
    expect(report.readyForAuthorization).toBe(false);
    // Corrida con respuestas guionadas y guía sin publicar: es un ensayo y no cuenta.
    expect(report.runs.rehearsals).toEqual(['ensayo-1']);
    expect(report.facts.confirmedFalse).toBe(0);
    expect(await run('report', '--from=2027-02-11', '--to=2027-02-10')).toBe(2);
  });
});

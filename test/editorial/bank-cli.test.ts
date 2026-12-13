import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runEditorialCli } from '../../src/editorial/cli.ts';
import { BEFORE_LAUNCH, catalogSnapshot, NOTES, spotify, work } from '../support/editorial.ts';

let dir: string;
let lines: string[];
let now = BEFORE_LAUNCH;

beforeEach(async () => {
  now = BEFORE_LAUNCH;
  dir = await mkdtemp(path.join(tmpdir(), 'bank-'));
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
    now: () => now,
  });
}
const json = () => JSON.parse(lines.join('\n')) as Record<string, unknown>;

async function approved(n: number) {
  await run(
    'propose',
    `--work=wrk_${n}`,
    `--notes-es=${NOTES.es}`,
    `--notes-en=${NOTES.en}`,
    '--write',
    '--json',
  );
  const id = (json().data as { id: string }).id;
  expect(await run('approve', id, '--write')).toBe(0);
  return id;
}

describe('órdenes bank y availability', () => {
  it('muestra, ensaya, fija y repone el banco', async () => {
    const a = await approved(1);
    const b = await approved(2);
    expect(await run('bank', 'set', `${b},${a}`, '--json')).toBe(0);
    expect(json()).toMatchObject({ dryRun: true, data: { entryIds: [b, a] } });
    expect(await run('bank', '--json')).toBe(0);
    expect(json()).toMatchObject({ entryIds: [], missing: 7 });
    expect(await run('bank', 'set', `${b},${a}`, '--write', '--reason=reservas')).toBe(0);
    expect(await run('bank', 'show', '--json')).toBe(0);
    expect(json()).toMatchObject({ entryIds: [b, a], missing: 5 });
    expect(await run('bank', 'refresh', '--write', '--json')).toBe(0);
    expect(json()).toMatchObject({ data: { removed: [], added: [], missing: 5 } });
    expect(await run('bank', 'vaciar')).toBe(1);
  });

  it('informa la disponibilidad de las fechas próximas sin llamar a Spotify', async () => {
    const a = await approved(1);
    await run('link', 'rec_1', `--spotify=${spotify(1)}`, '--write');
    expect(await run('assign', '2027-01-04', a, '--write')).toBe(0);
    now = new Date('2026-12-31T10:30:00Z');
    expect(await run('availability', '--json')).toBe(0);
    expect(json()).toEqual({
      spotifyBlockedUntil: null,
      dates: [
        {
          date: '2027-01-04',
          entryId: a,
          recordingId: 'rec_1',
          linked: true,
          status: 'unknown',
          due: 'checkpoint-72h',
        },
      ],
    });
  });
});

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAlertService } from '../../src/editorial/alerts.ts';
import { runEditorialCli } from '../../src/editorial/cli.ts';
import { InMemoryEditorialStore, type Item } from '../../src/editorial/store.ts';
import { EDITORIAL_MARKER } from '../../src/tracks/legacy-guard.ts';

const NOW = new Date('2027-01-09T23:00:00Z');
let dir: string;
let lines: string[];

const file = () => path.join(dir, 'editorial.json');
const saved = async () => JSON.parse(await readFile(file(), 'utf8').catch(() => '[]')) as Item[];

async function seed(items: Item[]) {
  await writeFile(file(), JSON.stringify(items));
}

async function run(...argv: string[]) {
  lines = [];
  return runEditorialCli([...argv, '--local', `--dir=${dir}`], {
    env: {},
    log: (line) => lines.push(line),
    now: () => NOW,
  });
}
const output = () => lines.join('\n');

async function withAlerts() {
  const store = new InMemoryEditorialStore();
  const alerts = createAlertService({ store, now: () => NOW });
  await alerts.raise({
    kind: 'schedule-gap',
    key: 'schedule-gap#2027-01-12',
    level: 'decision',
    summary: 'El 2027-01-12 no tiene canción',
    date: '2027-01-12',
  });
  await alerts.raise({
    kind: 'job-failed',
    key: 'job-failed#close',
    level: 'critical',
    summary: 'Falló el paso close del tick editorial (Error)',
  });
  await seed(await store.list('ALERT'));
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'editorial-alerts-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe('editorial alerts', () => {
  it('lista los avisos abiertos, del más grave al más leve', async () => {
    await withAlerts();
    expect(await run('alerts')).toBe(0);
    expect(output().split('\n')).toEqual([
      '2 aviso(s):',
      '[crítico] job-failed#close: Falló el paso close del tick editorial (Error) (aviso pendiente)',
      '[requiere decisión] schedule-gap#2027-01-12: El 2027-01-12 no tiene canción (aviso pendiente)',
    ]);
    expect(await run('alerts', '--level=decision', '--json')).toBe(0);
    expect((JSON.parse(output()) as { key: string }[]).map((a) => a.key)).toEqual([
      'schedule-gap#2027-01-12',
    ]);
  });

  it('sin avisos lo dice, y rechaza niveles o estados desconocidos', async () => {
    expect(await run('alerts')).toBe(0);
    expect(output()).toBe('Sin avisos.');
    expect(await run('alerts', '--level=urgente')).toBe(1);
    expect(await run('alerts', '--status=cerrada')).toBe(1);
  });

  it('resolver exige motivo y --write; muestra el aviso', async () => {
    await withAlerts();
    expect(await run('alerts', 'resolve', 'job-failed#close')).toBe(1);
    expect(output()).toContain('Falta --reason');
    expect(await run('alerts', 'resolve', 'job-failed#close', '--reason=reintentado a mano')).toBe(
      0,
    );
    expect(output()).toContain('Dry-run');
    expect((await saved()).find((i) => i.date === 'job-failed#close')?.data).toMatchObject({
      status: 'open',
    });
    expect(
      await run('alerts', 'resolve', 'job-failed#close', '--reason=reintentado a mano', '--write'),
    ).toBe(0);
    expect(output()).toContain('se reabre');
    expect((await saved()).find((i) => i.date === 'job-failed#close')?.data).toMatchObject({
      status: 'resolved',
      resolution: 'reintentado a mano',
    });
    expect(await run('alerts', '--status=resolved')).toBe(0);
    expect(output()).toContain('job-failed#close');
    expect(await run('alerts', 'show', 'job-failed#close')).toBe(0);
    expect(output()).toContain('"resolution": "reintentado a mano"');
    expect(await run('alerts', 'show', 'no-existe')).toBe(1);
  });
});

describe('editorial tick', () => {
  it('no se habilita sin el modelo editorial activo', async () => {
    expect(await run('tick', 'enable', '--reason=carga verificada', '--write')).toBe(1);
    expect(output()).toContain('carga inicial');
    expect(await saved()).toEqual([]);
  });

  it('habilita y deshabilita con motivo, y muestra el estado', async () => {
    await seed([
      { ...EDITORIAL_MARKER, version: 1, data: { activatedAt: '2026-12-20T00:00:00Z' } },
    ]);
    expect(await run('tick', 'status')).toBe(0);
    expect(output()).toContain('Tick: deshabilitado');
    expect(await run('tick', 'enable', '--reason=carga verificada')).toBe(0);
    expect(output()).toContain('Dry-run');
    expect(await run('tick', 'enable', '--reason=carga verificada', '--write')).toBe(0);
    expect(output()).toContain('Scheduler');
    expect(await run('tick', 'status', '--json')).toBe(0);
    expect(JSON.parse(output())).toMatchObject({
      editorialModel: true,
      enabled: true,
      config: { actor: 'mati', reason: 'carga verificada' },
      locked: false,
      lastRun: null,
    });
    expect(await run('tick', 'disable', '--reason=pausa', '--write')).toBe(0);
    expect(await run('tick', 'status')).toBe(0);
    expect(output()).toContain('Tick: deshabilitado');
    expect(await run('tick', 'reset')).toBe(1);
  });

  it('la ayuda lista las órdenes nuevas', async () => {
    expect(await run('help')).toBe(0);
    expect(output()).toContain('tick enable --reason=M');
    expect(output()).toContain('alerts resolve <clave>');
  });
});

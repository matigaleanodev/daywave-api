import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSpotifyPurgeCli, type PurgeCliDependencies } from '../../src/privacy/cli.ts';
import { fakeTable } from './fake-table.ts';
import {
  attributeValues,
  entryWithUrl,
  legacyItems,
  legacyLink,
  legacyTrack,
  NOW,
  playlistEntry,
  without,
} from './fixtures.ts';

const TABLE = 'tracks365-tracks';

function harness(seed: readonly object[] = legacyItems, options = {}) {
  const table = fakeTable(seed as Record<string, unknown>[], options);
  const lines: string[] = [];
  const createClient = vi.fn(() => table.client);
  const deps: PurgeCliDependencies = {
    defaults: { table: TABLE, region: 'us-east-1' },
    env: { AWS_PROFILE: 'fixture-profile' },
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    createClient,
    now: () => NOW,
    sleep: () => Promise.resolve(),
    pageSize: 3,
  };
  return { table, lines, deps, createClient, output: () => lines.join('\n') };
}

/** Además de lo que pasa por `out`/`err`, nada puede salir por la consola del proceso. */
let printed: string[];
beforeEach(() => {
  printed = [];
  const capture = (...args: unknown[]) => void printed.push(args.map(String).join(' '));
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'info').mockImplementation(capture);
  vi.spyOn(process.stdout, 'write').mockImplementation(
    (chunk) => (printed.push(String(chunk)), true),
  );
  vi.spyOn(process.stderr, 'write').mockImplementation(
    (chunk) => (printed.push(String(chunk)), true),
  );
});
afterEach(() => vi.restoreAllMocks());

const expectNoValues = (output: string, items: readonly object[]) => {
  for (const value of attributeValues(items)) expect(output).not.toContain(value);
};

describe('scripts/spotify-purge (CLI)', () => {
  it('el ensayo es el modo por omisión y no escribe', async () => {
    const h = harness();
    expect(await runSpotifyPurgeCli([], h.deps)).toBe(0);
    expect(h.table.writes()).toEqual([]);
    expect(h.createClient).toHaveBeenCalledWith({
      region: 'us-east-1',
      profile: 'fixture-profile',
    });
    const report = JSON.parse(h.lines.find((line) => line.startsWith('{'))!) as { mode: string };
    expect(report.mode).toBe('dry-run');
    expect(h.output()).toContain('dry run: 10 items would change; nothing was written');
  });

  it('se niega a escribir sin --confirm con el nombre de la tabla', async () => {
    for (const args of [['--write'], ['--write', '--confirm=otra-tabla']]) {
      const h = harness();
      expect(await runSpotifyPurgeCli(args, h.deps)).toBe(1);
      expect(h.createClient).not.toHaveBeenCalled();
      expect(h.output()).toContain('--confirm=<table name>');
    }
    const custom = harness();
    expect(
      await runSpotifyPurgeCli(['--table=copia', '--write', `--confirm=${TABLE}`], custom.deps),
    ).toBe(1);
  });

  it('exige perfil explícito y no combina --write con --verify', async () => {
    const h = harness();
    h.deps.env = {};
    expect(await runSpotifyPurgeCli([], h.deps)).toBe(1);
    expect(h.output()).toContain('ambient credentials are not used');
    const both = harness();
    expect(await runSpotifyPurgeCli(['--write', `--confirm=${TABLE}`, '--verify'], both.deps)).toBe(
      1,
    );
    expect(both.createClient).not.toHaveBeenCalled();
  });

  it('en GitHub Actions usa las credenciales OIDC del job sin perfil', async () => {
    const h = harness([]);
    h.deps.env = { GITHUB_ACTIONS: 'true', AWS_ACCESS_KEY_ID: 'fixture-key' };
    expect(await runSpotifyPurgeCli([], h.deps)).toBe(0);
    expect(h.createClient).toHaveBeenCalledWith({ region: 'us-east-1' });
    expect(h.output()).toContain('target: tracks365-tracks (us-east-1, github-oidc) — dry-run');
    expect(h.output()).not.toContain('fixture-key');
    // Fuera de GitHub Actions, unas credenciales sueltas en el entorno no alcanzan.
    const local = harness([]);
    local.deps.env = { AWS_ACCESS_KEY_ID: 'fixture-key' };
    expect(await runSpotifyPurgeCli([], local.deps)).toBe(1);
    expect(local.createClient).not.toHaveBeenCalled();
  });

  it('acepta --table, --region y --profile', async () => {
    const h = harness([]);
    const args = [
      '--table=copia',
      '--region=sa-east-1',
      '--profile=otro',
      '--write',
      '--confirm=copia',
    ];
    expect(await runSpotifyPurgeCli(args, h.deps)).toBe(0);
    expect(h.createClient).toHaveBeenCalledWith({ region: 'sa-east-1', profile: 'otro' });
    expect(h.output()).toContain('target: copia (sa-east-1, profile otro) — write');
  });

  it('escribe, verifica y nunca imprime valores de los ítems', async () => {
    const seed = [...legacyItems, entryWithUrl];
    const h = harness(seed);
    expect(await runSpotifyPurgeCli(['--write', `--confirm=${TABLE}`], h.deps)).toBe(2);
    expect(h.output()).toContain('ENTRY');
    expect(await runSpotifyPurgeCli(['--verify'], h.deps)).toBe(1);
    // Tras resolver a mano lo que quedó para revisión, la verificación pasa.
    h.table.items.delete(`ENTRY\u0000${entryWithUrl.date}`);
    expect(await runSpotifyPurgeCli(['--verify'], h.deps)).toBe(0);
    expect(h.output()).toContain('verify: no Spotify data found');
    expect(await runSpotifyPurgeCli([], h.deps)).toBe(0);

    expectNoValues(h.output(), seed);
    expect(h.output()).not.toMatch(/id#x/);
    expect(printed).toEqual([]);
  });

  it('un conflicto persistente sale con 2 e informa la clave', async () => {
    const h = harness([legacyLink], {
      beforeWrite: (_command: unknown, items: Map<string, Record<string, unknown>>) => {
        for (const item of items.values()) item.version = (item.version as number) + 1;
      },
    });
    expect(await runSpotifyPurgeCli(['--write', `--confirm=${TABLE}`], h.deps)).toBe(2);
    expect(h.output()).toContain(legacyLink.date);
    expectNoValues(h.output(), [legacyLink]);
  });

  it('un error del servicio se informa solo por su nombre', async () => {
    const h = harness([legacyTrack], {
      beforeWrite: () => {
        throw Object.assign(new Error(`bad item ${legacyTrack.spotifyUrl}`), {
          name: 'ValidationException',
        });
      },
    });
    expect(await runSpotifyPurgeCli(['--write', `--confirm=${TABLE}`], h.deps)).toBe(1);
    expect(h.output()).toContain('failed: Write failed on TRACK: ValidationException');
    expectNoValues(h.output(), [legacyTrack]);
  });

  describe('--check-file', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(path.join(tmpdir(), 'spotify-purge-'));
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    it('revisa archivos locales sin tocar DynamoDB ni imprimir valores', async () => {
      const links = path.join(dir, 'spotify-links.json');
      const load = path.join(dir, 'tracks.json');
      const clean = path.join(dir, 'catalog.json');
      await writeFile(
        links,
        JSON.stringify({ rec_fixture000001: { trackId: legacyLink.data.trackId } }),
      );
      const track = without(legacyTrack, 'pk');
      await writeFile(load, JSON.stringify([track, track]));
      await writeFile(clean, JSON.stringify({ works: [], artists: [], xrefs: {} }));
      const h = harness();
      const args = [`--check-file=${links}`, `--check-file=${load}`, `--check-file=${clean}`];
      expect(await runSpotifyPurgeCli(args, h.deps)).toBe(1);
      expect(h.createClient).not.toHaveBeenCalled();
      expect(h.output()).toContain(`${links}: 1 Spotify fields at <key>.trackId`);
      expect(h.output()).toContain(
        `${load}: 8 Spotify fields at [].spotifyTrackId, [].spotifyUrl, [].coverUrl, [].spotifyArtistId`,
      );
      expect(h.output()).toContain(`${clean}: clean`);
      expectNoValues(h.output(), [legacyTrack, legacyLink, playlistEntry]);
    });

    it('no se combina con escrituras', async () => {
      const h = harness();
      expect(await runSpotifyPurgeCli(['--check-file=x.json', '--verify'], h.deps)).toBe(1);
    });
  });
});

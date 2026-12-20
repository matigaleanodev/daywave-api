import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSpotifyPurgeCli, type PurgeCliDependencies } from '../../src/privacy/cli.ts';
import {
  IDENTIFICATIONS_KIND,
  parseIdentifications,
  type IdentificationFile,
} from '../../src/privacy/identifications.ts';
import { exitCodeOf, runPurge } from '../../src/privacy/purge.ts';
import { findSpotifyData } from '../../src/privacy/spotify-data.ts';
import { fakeTable } from './fake-table.ts';
import {
  attributeValues,
  legacyItems,
  legacyLink,
  legacyLinkWithoutAvailability,
  NOW,
  ownLink,
  trackId,
  trackUrl,
} from './fixtures.ts';

const APPROVAL = {
  by: 'Mati',
  date: '2026-12-18',
  source: 'Docs/handoffs/fixture.es.md',
  quote: 'Mati aprueba la identificación de la grabación de prueba',
};
const accepted = {
  recordingId: 'rec_fixture000001',
  slot: '2027-01-28',
  identification: 'accepted',
  tolerate: ['title-mismatch'],
  approval: APPROVAL,
};
const pending = {
  recordingId: 'rec_fixture000002',
  slot: 'respaldo 4',
  knownReasons: ['duration-mismatch'],
  evidence: 'informe de prueba',
};
const fileOf = (extra: Record<string, unknown> = {}) => ({
  kind: IDENTIFICATIONS_KIND,
  version: 1,
  identifications: [accepted],
  pending: [pending],
  ...extra,
});

const parsed = (input: unknown): IdentificationFile => {
  const result = parseIdentifications(input);
  if (!result.ok) throw new Error(result.errors.join('; '));
  return result.value;
};
const errorsOf = (input: unknown) => {
  const result = parseIdentifications(input);
  return result.ok ? [] : result.errors;
};

describe('parseIdentifications', () => {
  it('acepta identificaciones aprobadas y decisiones pendientes sin aplicarlas', () => {
    const file = parsed(fileOf());
    expect([...file.apply.values()]).toEqual([
      {
        recordingId: 'rec_fixture000001',
        slot: '2027-01-28',
        identification: 'accepted',
        tolerate: ['title-mismatch'],
      },
    ]);
    expect(file.pending).toEqual([
      { recordingId: 'rec_fixture000002', slot: 'respaldo 4', knownReasons: ['duration-mismatch'] },
    ]);
  });

  it('ordena y deduplica las tolerancias; verified no lleva tolerancias ni aprobación', () => {
    const file = parsed(
      fileOf({
        identifications: [
          { ...accepted, tolerate: ['title-mismatch', 'duration-mismatch', 'title-mismatch'] },
          { recordingId: 'rec_fixture000003', slot: '2027-01-02', identification: 'verified' },
        ],
        pending: [],
      }),
    );
    expect(file.apply.get('rec_fixture000001')?.tolerate).toEqual([
      'duration-mismatch',
      'title-mismatch',
    ]);
    expect(file.apply.get('rec_fixture000003')).toEqual({
      recordingId: 'rec_fixture000003',
      slot: '2027-01-02',
      identification: 'verified',
    });
  });

  it('sin aprobación de Mati no hay tolerancia', () => {
    const unapproved: Record<string, unknown> = { ...accepted };
    delete unapproved.approval;
    expect(errorsOf(fileOf({ identifications: [unapproved] }))).toEqual([
      "identifications[0].approval: an accepted identification needs Mati's approval",
    ]);
    expect(
      errorsOf(fileOf({ identifications: [{ ...accepted, approval: { ...APPROVAL, by: 'X' } }] })),
    ).toEqual(['identifications[0].approval.by: must be Mati']);
    expect(
      errorsOf(
        fileOf({ identifications: [{ ...accepted, approval: { ...APPROVAL, quote: '' } }] }),
      ),
    ).toEqual(['identifications[0].approval.quote: required']);
  });

  it('rechaza motivos no tolerables, accepted sin motivos y verified con motivos', () => {
    expect(
      errorsOf(fileOf({ identifications: [{ ...accepted, tolerate: ['artist-mismatch'] }] })),
    ).toEqual([
      'identifications[0].tolerate: only duration-unknown, duration-mismatch, other-version, title-mismatch are allowed',
    ]);
    expect(errorsOf(fileOf({ identifications: [{ ...accepted, tolerate: [] }] }))).toEqual([
      'identifications[0].tolerate: accepted needs at least one tolerance',
    ]);
    expect(
      errorsOf(fileOf({ identifications: [{ ...accepted, identification: 'verified' }] })),
    ).toEqual(['identifications[0].tolerate: verified admits no tolerances']);
    expect(
      errorsOf(fileOf({ pending: [{ ...pending, knownReasons: ['not-playable'] }] })),
    ).toHaveLength(1);
  });

  it('rechaza grabaciones repetidas, claves ajenas y lugares desconocidos', () => {
    expect(
      errorsOf(fileOf({ pending: [{ ...pending, recordingId: accepted.recordingId }] })),
    ).toEqual(['pending[0].recordingId: rec_fixture000001 is listed twice']);
    expect(errorsOf(fileOf({ identifications: [{ ...accepted, recordingId: 'wrk_1' }] }))).toEqual([
      'identifications[0].recordingId: must be an own recording id (rec_…)',
    ]);
    expect(errorsOf(fileOf({ identifications: [{ ...accepted, slot: 'respaldo 8' }] }))).toEqual([
      'identifications[0].slot: must be AAAA-MM-DD or "respaldo N" (1 to 7)',
    ]);
    expect(errorsOf({ ...fileOf(), kind: 'otro', version: 2 })).toEqual([
      `kind: must be ${IDENTIFICATIONS_KIND}`,
      'version: must be 1',
    ]);
  });

  it('rechaza el archivo entero si trae datos de Spotify, sin citar valores', () => {
    for (const dirty of [
      fileOf({ identifications: [{ ...accepted, trackId: trackId(7) }] }),
      fileOf({ identifications: [{ ...accepted, approval: { ...APPROVAL, quote: trackUrl(7) } }] }),
      fileOf({ pending: [{ ...pending, evidence: `id ${trackId(7)}` }] }),
    ]) {
      const errors = errorsOf(dirty);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/^Spotify data is not allowed \(at /);
      expect(errors.join('\n')).not.toContain(trackId(7));
    }
  });
});

describe('runPurge con identificaciones', () => {
  const now = () => NOW;

  it('convierte el LINK legado listado con su identificación y tolerancias, y el resto a verified', async () => {
    const table = fakeTable(legacyItems);
    const identifications = parsed(fileOf());
    const report = await runPurge(table.client, 't', { mode: 'write', now, identifications });

    const link = (rec: string) => table.all().find((item) => item.date === `spotify#${rec}`);
    expect(link('rec_fixture000001')).toEqual({
      pk: 'LINK',
      date: 'spotify#rec_fixture000001',
      version: legacyLink.version + 1,
      data: {
        identification: 'accepted',
        tolerate: ['title-mismatch'],
        linkedAt: legacyLink.data.linkedAt,
      },
    });
    // Pendiente: no se aplica; queda como la deja la limpieza.
    expect(link('rec_fixture000002')?.data).toEqual({
      identification: 'verified',
      linkedAt: legacyLinkWithoutAvailability.data.linkedAt,
    });
    expect(link('rec_fixture000003')).toEqual(ownLink);
    expect(report.links).toEqual([
      {
        recordingId: 'rec_fixture000001',
        identification: 'accepted',
        tolerate: ['title-mismatch'],
        from: 'file',
      },
      { recordingId: 'rec_fixture000002', identification: 'verified', from: 'default' },
    ]);
    expect(report.identifications?.apply).toEqual([
      { ...parsed(fileOf()).apply.get('rec_fixture000001'), status: 'applied' },
    ]);
    expect(report.partitions.LINK?.paths).toMatchObject({ 'data.tolerate': 1 });
    expect(exitCodeOf(report)).toBe(0);
    expect(findSpotifyData(table.all())).toEqual([]);

    const verify = await runPurge(table.client, 't', { mode: 'verify', now, identifications });
    expect(verify.identifications?.apply.map((entry) => entry.status)).toEqual(['ok']);
    expect(exitCodeOf(verify)).toBe(0);
  });

  it('el ensayo lista la identificación que quedaría por grabación sin escribir', async () => {
    const table = fakeTable(legacyItems);
    const report = await runPurge(table.client, 't', {
      mode: 'dry-run',
      now,
      identifications: parsed(fileOf()),
    });
    expect(table.writes()).toEqual([]);
    expect(report.links?.map((l) => [l.recordingId, l.identification, l.from])).toEqual([
      ['rec_fixture000001', 'accepted', 'file'],
      ['rec_fixture000002', 'verified', 'default'],
    ]);
    expect(report.identifications?.apply.map((entry) => entry.status)).toEqual(['purge']);
    expect(report.identifications?.pending).toEqual(parsed(fileOf()).pending);
  });

  it('un LINK ya propio con otra identificación se informa con la orden link equivalente', async () => {
    const table = fakeTable(legacyItems);
    const identifications = parsed(
      fileOf({
        identifications: [
          { ...accepted, recordingId: 'rec_fixture000003' },
          { ...accepted, recordingId: 'rec_fixture000009', slot: 'respaldo 7' },
        ],
        pending: [],
      }),
    );
    const report = await runPurge(table.client, 't', { mode: 'write', now, identifications });
    expect(table.all().find((item) => item.date === 'spotify#rec_fixture000003')).toEqual(ownLink);
    expect(
      report.identifications?.apply.map(({ recordingId, status, command }) => ({
        recordingId,
        status,
        command,
      })),
    ).toEqual([
      {
        recordingId: 'rec_fixture000003',
        status: 'link',
        command:
          'node scripts/editorial.ts link rec_fixture000003 --identification=accepted --tolerate=title-mismatch --work=<obra> --expected-version=<N> --expected-link-version=<L> --reason=<motivo> --write',
      },
      { recordingId: 'rec_fixture000009', status: 'missing', command: undefined },
    ]);
    expect(exitCodeOf(report)).toBe(2);
    const verify = await runPurge(table.client, 't', { mode: 'verify', now, identifications });
    expect(exitCodeOf(verify)).toBe(1);
  });

  it('un LINK propio que ya coincide queda ok', async () => {
    const table = fakeTable([
      { ...ownLink, data: { ...ownLink.data, tolerate: ['title-mismatch'] } },
    ]);
    const report = await runPurge(table.client, 't', {
      mode: 'verify',
      now,
      identifications: parsed(
        fileOf({ identifications: [{ ...accepted, recordingId: 'rec_fixture000003' }] }),
      ),
    });
    expect(report.identifications?.apply.map((entry) => entry.status)).toEqual(['ok']);
    expect(exitCodeOf(report)).toBe(0);
  });
});

describe('scripts/spotify-purge --identifications', () => {
  let dir: string;
  let printed: string[];
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'identifications-'));
    printed = [];
    const capture = (...args: unknown[]) => void printed.push(args.map(String).join(' '));
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  function harness() {
    const table = fakeTable(legacyItems);
    const lines: string[] = [];
    const deps: PurgeCliDependencies = {
      defaults: { table: 'tracks365-tracks', region: 'us-east-1' },
      env: { AWS_PROFILE: 'fixture-profile' },
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      createClient: () => table.client,
      now: () => NOW,
      sleep: () => Promise.resolve(),
    };
    return { table, lines, deps, output: () => lines.join('\n') };
  }
  const write = async (content: unknown) => {
    const file = path.join(dir, 'identificaciones.json');
    await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
  };

  it('en el ensayo informa por grabación qué identificación quedaría, sin valores de Spotify', async () => {
    const h = harness();
    const file = await write(fileOf());
    expect(await runSpotifyPurgeCli([`--identifications=${file}`], h.deps)).toBe(0);
    expect(h.table.writes()).toEqual([]);
    expect(h.output()).toContain('1 identifications to apply, 1 pending decisions (not applied)');
    expect(h.output()).toContain('2027-01-28 rec_fixture000001: accepted [title-mismatch] · purge');
    expect(h.output()).toContain(
      'respaldo 4 rec_fixture000002: pending decision (duration-mismatch) · stays as the purge leaves it',
    );
    for (const value of attributeValues(legacyItems)) {
      if (findSpotifyData(value).length > 0 || /^x{21}\d$/.test(value)) {
        expect(h.output()).not.toContain(value);
      }
    }
    expect(printed).toEqual([]);
  });

  it('con --write aplica las identificaciones del archivo', async () => {
    const h = harness();
    const file = await write(fileOf());
    expect(
      await runSpotifyPurgeCli(
        [`--identifications=${file}`, '--write', '--confirm=tracks365-tracks'],
        h.deps,
      ),
    ).toBe(0);
    const link = h.table.all().find((item) => item.date === 'spotify#rec_fixture000001');
    expect(link?.data).toMatchObject({ identification: 'accepted', tolerate: ['title-mismatch'] });
    expect(h.output()).toContain('rec_fixture000001: accepted [title-mismatch] · applied');
  });

  it('un archivo inválido corta antes de leer la tabla', async () => {
    const h = harness();
    const createClient = vi.fn(h.deps.createClient);
    const file = await write(fileOf({ identifications: [{ ...accepted, url: trackUrl(5) }] }));
    expect(
      await runSpotifyPurgeCli([`--identifications=${file}`], { ...h.deps, createClient }),
    ).toBe(1);
    expect(createClient).not.toHaveBeenCalled();
    expect(h.output()).toContain('Spotify data is not allowed');
    expect(h.output()).not.toContain(trackId(5));
    expect(await runSpotifyPurgeCli([`--identifications=${await write('{')}`], h.deps)).toBe(1);
    expect(
      await runSpotifyPurgeCli([`--identifications=${file}`, `--check-file=${file}`], h.deps),
    ).toBe(1);
  });
});

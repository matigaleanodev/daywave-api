import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { editorialRequest } from '../../src/admin/editorial-requests.ts';
import { runEditorialCli } from '../../src/editorial/cli.ts';

describe('CLI protegida', () => {
  it('conecta la lectura protegida de X en su propio script sin invocar el bot', () => {
    const run = spawnSync(
      process.execPath,
      [
        'scripts/x-posts.ts',
        'next',
        '--from=2027-01-01',
        '--count=1',
        '--local',
        `--dir=${join(tmpdir(), randomUUID())}`,
        '--json',
      ],
      { encoding: 'utf8' },
    );
    expect(run.status, run.stderr || run.stdout).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      from: '2027-01-01',
      posts: [{ date: '2027-01-01' }],
    });
  });

  it('firma remotamente por la puerta de la CLI y conserva dry-run y precondiciones', async () => {
    const remote = vi.fn(async () => ({
      data: { date: '2027-01-01' },
      evaluation: null,
      eventId: null,
    }));
    const backend = vi.fn();
    const log = vi.fn();
    const status = await runEditorialCli(
      [
        'replace',
        '2027-01-01',
        'ent_1',
        '--reason=ensayo',
        '--expected-version=4',
        '--request-id=ensayo-07',
        '--json',
      ],
      { env: { AWS_PROFILE: 'operator' }, log, backend, remote } as Parameters<
        typeof runEditorialCli
      >[1],
    );
    expect(status).toBe(0);
    expect(backend).not.toHaveBeenCalled();
    expect(remote).toHaveBeenCalledWith({
      method: 'PUT',
      path: '/days/2027-01-01',
      body: {
        entryId: 'ent_1',
        replace: true,
        expectedVersion: 4,
        reason: 'ensayo',
        requestId: 'ensayo-07',
        dryRun: true,
      },
    });
    expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ data: { date: '2027-01-01' } });
  });
});

describe('CLI protegida: catálogo', () => {
  const values = (extra: Record<string, unknown>) =>
    ({ write: true, reason: 'motivo', 'request-id': 'cli-catalog-1', ...extra }) as Parameters<
      typeof editorialRequest
    >[1];

  it('arma las tres escrituras del catálogo con motivo, versión e idempotencia', () => {
    expect(
      editorialRequest(
        ['work-add', undefined, undefined],
        values({ title: 'Faro Azul', artist: 'Los Inventados', year: '1991' }),
      ),
    ).toEqual({
      method: 'POST',
      path: '/works',
      body: {
        requestId: 'cli-catalog-1',
        dryRun: false,
        reason: 'motivo',
        title: 'Faro Azul',
        artist: 'Los Inventados',
        year: 1991,
      },
    });
    expect(
      editorialRequest(
        ['work-correct', 'wrk_1', undefined],
        values({ field: 'album', value: 'Disco', source: 'librillo', 'expected-version': '3' }),
      ),
    ).toMatchObject({
      method: 'PATCH',
      path: '/works/wrk_1',
      body: { field: 'album', value: 'Disco', source: 'librillo', expectedVersion: 3 },
    });
    expect(
      editorialRequest(['work-enrich', 'wrk_1', undefined], values({ 'expected-version': '3' })),
    ).toMatchObject({ method: 'POST', path: '/works/wrk_1/enrich', body: { expectedVersion: 3 } });
  });

  it('sin --write es dry-run y sin motivo o versión no arma nada', () => {
    const dry = editorialRequest(
      ['work-enrich', 'wrk_1', undefined],
      values({ write: false, 'expected-version': '1' }),
    );
    expect(dry.body).toMatchObject({ dryRun: true });
    expect(() =>
      editorialRequest(['work-enrich', 'wrk_1', undefined], values({ reason: undefined })),
    ).toThrow();
    expect(() => editorialRequest(['work-enrich', 'wrk_1', undefined], values({}))).toThrow(
      /--expected-version/,
    );
  });
});

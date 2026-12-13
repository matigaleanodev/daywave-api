import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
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

import { describe, expect, it, vi } from 'vitest';
import { runSocialCli, type SocialCliDependencies } from '../../src/social/cli.ts';
import { createSocialComposer } from '../../src/social/composer.ts';
import { InMemoryDistributionStore } from '../../src/social/store.ts';
import { SocialRequestError } from '../../src/social/types.ts';
import { preparedTrack } from '../support/music.ts';
import { fakeClient, fakeComposer, NOTE_EN } from '../support/social.ts';

const SAMPLE = {
  title: 'Sample Song',
  artist: 'Sample Artist',
  album: 'Sample Album',
  releaseYear: 1991,
  note: NOTE_EN,
};

function world(nowIso = '2026-12-20T15:00:00Z') {
  const store = new InMemoryDistributionStore();
  const clients = {
    instagram: fakeClient('instagram'),
    threads: fakeClient('threads'),
    facebook: fakeClient('facebook'),
  };
  const composer = fakeComposer();
  const previewComposer = fakeComposer();
  const deps: SocialCliDependencies = {
    now: () => new Date(nowIso),
    store,
    composer,
    previewComposer,
    sources: {
      repository: {
        getByDate: vi.fn(async (date: string) =>
          date === '2027-01-02' ? preparedTrack(date, 1, { descriptionEn: NOTE_EN }) : null,
        ),
      },
      extras: { listExtras: vi.fn(async () => []) },
    },
    guard: { upcoming: vi.fn(async () => [{ title: 'Scheduled', artist: 'Someone' }]) },
    clients,
    readSample: vi.fn(async () => SAMPLE),
  };
  return { deps, store, clients, composer, previewComposer };
}

describe('runSocialCli', () => {
  it('check consulta la cuenta de cada canal pedido y no publica', async () => {
    const { deps, clients } = world();
    clients.facebook.check = async () => {
      throw new Error('boom');
    };

    const result = await runSocialCli(['check'], deps);

    expect(result).toEqual([
      { channel: 'instagram', ok: true, accountId: 'instagram-account', username: 'daywave365' },
      { channel: 'threads', ok: true, accountId: 'threads-account', username: 'daywave365' },
      { channel: 'facebook', ok: false, error: 'Error' },
    ]);
    expect(clients.threads.publishCalls).toBe(0);
  });

  it('status lista DIST oficial o DISTPRE', async () => {
    const { deps, store } = world();
    await store.reserve({ scope: 'prelaunch', key: 'pre_abc', channel: 'threads' }, 'a1', 'now');

    expect(await runSocialCli(['status'], deps)).toEqual([]);
    expect(await runSocialCli(['status', '--prelaunch'], deps)).toEqual([
      expect.objectContaining({ editionKey: 'pre_abc', channel: 'threads', status: 'POSTING' }),
    ]);
  });

  it('preview muestra lo que saldría a una hora dada sin escribir ni publicar', async () => {
    const { deps, store, clients, previewComposer, composer } = world();

    const result = await runSocialCli(
      ['preview', '--at', '2027-01-02T13:00:00Z', '--channel', 'threads'],
      deps,
    );

    expect(result).toEqual([
      expect.objectContaining({ key: '2027-01-02', channel: 'threads', ok: true }),
    ]);
    expect(previewComposer.calls).toHaveLength(1);
    expect(composer.calls).toHaveLength(0);
    expect(clients.threads.publishCalls).toBe(0);
    expect(await store.list('official')).toEqual([]);
  });

  it('prelaunch publish sin --write solo arma la prueba', async () => {
    const { deps, store, clients, previewComposer } = world();

    const result = await runSocialCli(
      ['prelaunch', 'publish', '--id', 'format-check', '--format', 'daily', '--sample', 's.json'],
      deps,
    );

    expect(result).toMatchObject({ dryRun: true, key: 'pre_format-check' });
    expect(previewComposer.calls.map(([, channel]) => channel)).toEqual([
      'instagram',
      'threads',
      'facebook',
    ]);
    expect(clients.instagram.publishCalls).toBe(0);
    expect(await store.list('prelaunch')).toEqual([]);
  });

  it('prelaunch publish --write exige canales explícitos y escribe solo en DISTPRE', async () => {
    const { deps, store, clients } = world();
    const base = ['prelaunch', 'publish', '--id', 'format-check', '--format', 'extra'];

    await expect(runSocialCli([...base, '--sample', 's.json', '--write'], deps)).rejects.toThrow(
      '--write needs at least one --channel',
    );

    const result = await runSocialCli(
      [...base, '--sample', 's.json', '--write', '--channel', 'threads'],
      deps,
    );

    expect(result).toEqual([
      expect.objectContaining({ key: 'pre_format-check', channel: 'threads', status: 'POSTED' }),
    ]);
    expect(clients.threads.publishCalls).toBe(1);
    expect(clients.instagram.publishCalls).toBe(0);
    expect(await store.list('official')).toEqual([]);
    expect(await store.list('prelaunch')).toHaveLength(1);
  });

  it('publica el texto del compositor real y verifica el mismo ID sin reenviar', async () => {
    const { deps, clients } = world();
    deps.composer = createSocialComposer({
      renderer: async () => ({
        render: () => ({
          bytes: new Uint8Array([1]),
          contentType: 'image/jpeg',
          width: 1080,
          height: 1350,
        }),
      }),
      host: { publish: async () => ({ url: 'https://images.test/sample.jpg' }) },
    });
    const args = [
      'prelaunch',
      'publish',
      '--id',
      'format-check',
      '--format',
      'daily',
      '--sample',
      's.json',
      '--write',
      '--channel',
      'threads',
    ];
    await runSocialCli(args, deps);
    await runSocialCli(args, deps);
    expect(clients.threads.publishCalls).toBe(1);
    expect(clients.threads.published[0]?.text).toContain('PREVIEW EDITION · 000');
    await expect(
      runSocialCli(
        ['prelaunch', 'reconcile', '--id', 'format-check', '--channel', 'threads'],
        deps,
      ),
    ).resolves.toEqual([expect.objectContaining({ postId: 'threads-1', verified: true })]);
  });

  it('rechaza una muestra que es una canción programada', async () => {
    const { deps } = world();
    deps.readSample = async () => ({ ...SAMPLE, title: 'Scheduled', artist: 'Someone' });

    await expect(
      runSocialCli(
        ['prelaunch', 'publish', '--id', 'leak', '--format', 'daily', '--sample', 's.json'],
        deps,
      ),
    ).rejects.toThrow('SAMPLE_IS_SCHEDULED');
  });

  it('prelaunch reconcile revisa los canales pedidos sin publicar', async () => {
    const { deps, clients } = world();

    const result = await runSocialCli(
      ['prelaunch', 'reconcile', '--id', 'format-check', '--channel', 'facebook'],
      deps,
    );

    expect(result).toEqual([{ key: 'pre_format-check', channel: 'facebook', status: 'NOT_FOUND' }]);
    expect(clients.facebook.publishCalls).toBe(0);
  });

  it('un comando o canal desconocido es un error de uso', async () => {
    const { deps } = world();
    await expect(runSocialCli(['publish'], deps)).rejects.toThrow('Usage');
    await expect(runSocialCli(['check', '--channel', 'x'], deps)).rejects.toThrow(
      'Unknown channel',
    );
  });

  it('status y check muestran el diagnóstico sanitizado del proveedor', async () => {
    const { deps, store, clients } = world();
    const diagnostic = { code: 200, subcode: 1815, message: 'denied' };
    const ref = { scope: 'prelaunch', key: 'pre_abc', channel: 'facebook' } as const;
    await store.reserve(ref, 'a', '2026-12-20T14:00:00Z');
    await store.finish(
      ref,
      { status: 'POSTING', attemptId: 'a', updatedAt: '2026-12-20T14:00:00Z' },
      { status: 'RETRYABLE', updatedAt: '2026-12-20T14:00:01Z', reason: 'AUTH', diagnostic },
    );
    expect(await runSocialCli(['prelaunch', 'status', '--channel', 'facebook'], deps)).toEqual([
      expect.objectContaining({ editionKey: 'pre_abc', reason: 'AUTH', diagnostic }),
    ]);
    clients.facebook.check = async () => {
      throw new SocialRequestError('AUTH', { diagnostic });
    };
    expect(await runSocialCli(['check', '--channel', 'facebook'], deps)).toEqual([
      { channel: 'facebook', ok: false, error: 'AUTH', diagnostic },
    ]);
  });
});

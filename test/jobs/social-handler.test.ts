import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSocialHandler, socialImageHostFrom } from '../../src/jobs/social-handler.ts';
import { S3SocialImageHost } from '../../src/social/image-host/s3-image-host.ts';
import { InMemoryDistributionStore } from '../../src/social/store.ts';
import { SocialRequestError } from '../../src/social/types.ts';
import { preparedTrack } from '../support/music.ts';
import { fakeClient, fakeComposer, NOTE_EN } from '../support/social.ts';

function world() {
  const store = new InMemoryDistributionStore();
  const clients = {
    instagram: fakeClient('instagram'),
    threads: fakeClient('threads'),
    facebook: fakeClient('facebook'),
  };
  const deps = {
    now: () => new Date('2027-01-02T13:00:00Z'),
    store,
    composer: fakeComposer(),
    repository: {
      getByDate: vi.fn(async (date: string) =>
        date <= '2027-01-02' ? preparedTrack(date, 1, { descriptionEn: NOTE_EN }) : null,
      ),
    },
    extras: { listExtras: vi.fn(async () => []) },
    clients: [clients.instagram, clients.threads, clients.facebook],
  };
  return { store, clients, deps };
}

afterEach(() => vi.restoreAllMocks());

describe('social handler', () => {
  it('distribuye en todos los canales habilitados y registra una línea por canal sin títulos', async () => {
    const { deps, clients } = world();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const handler = createSocialHandler(() => deps);

    const results = await handler({ scheduledTime: '2027-01-02T13:00:00Z' });

    expect(results.map((r) => [r.channel, r.status])).toEqual([
      ['instagram', 'POSTED'],
      ['threads', 'POSTED'],
      ['facebook', 'POSTED'],
    ]);
    expect(clients.threads.publishCalls).toBe(1);
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ event: 'social', key: '2027-01-02' });
      expect(line).not.toMatch(/title|artist|text/i);
    }
  });

  it('con channel procesa solo ese canal', async () => {
    const { deps, clients } = world();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const results = await createSocialHandler(() => deps)({ channel: 'threads' });

    expect(results.map((r) => r.channel)).toEqual(['threads']);
    expect(clients.instagram.publishCalls).toBe(0);
    expect(clients.facebook.publishCalls).toBe(0);
  });

  it('rechaza un canal desconocido o una hora inválida sin tocar nada', async () => {
    const { deps, store } = world();
    const handler = createSocialHandler(() => deps);

    await expect(handler({ channel: 'x' })).rejects.toThrow('Invalid social job event');
    await expect(handler({ scheduledTime: 'mañana' })).rejects.toThrow('Invalid social job event');
    expect(await store.list('official')).toEqual([]);
  });

  it('un canal no habilitado no publica nada', async () => {
    const { deps } = world();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const results = await createSocialHandler(() => ({ ...deps, clients: [] }))({
      channel: 'facebook',
    });

    expect(results).toEqual([]);
  });

  it('procesa todos los canales y después falla si alguno falló de forma inesperada', async () => {
    const { deps, clients } = world();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    clients.instagram.next(async () => {
      throw new TypeError('boom');
    });

    await expect(createSocialHandler(() => deps)({})).rejects.toThrow(
      'Social distribution job failed',
    );

    expect(clients.threads.publishCalls).toBe(1);
    expect(clients.facebook.publishCalls).toBe(1);
    expect(error.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
      expect.objectContaining({ channel: 'instagram', status: 'FAILED' }),
    );
  });

  it('un rechazo o un resultado ambiguo se registran como error pero no hacen fallar la corrida', async () => {
    const { deps, clients } = world();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    clients.instagram.next(async () => {
      throw new SocialRequestError('REJECTED', { beforeWrite: true });
    });
    clients.facebook.next(async () => {
      throw new SocialRequestError('AMBIGUOUS');
    });

    const results = await createSocialHandler(() => deps)({});

    expect(results.map((r) => r.status)).toEqual(['BLOCKED', 'POSTED', 'UNKNOWN']);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('un fallo de credenciales se registra como error aunque quede para reintentar', async () => {
    const { deps, clients } = world();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    clients.threads.next(async () => {
      throw new SocialRequestError('AUTH', { beforeWrite: true });
    });

    const results = await createSocialHandler(() => deps)({});

    expect(results.find((r) => r.channel === 'threads')?.status).toBe('RETRYABLE');
    expect(error.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      expect.objectContaining({ channel: 'threads', status: 'RETRYABLE', reason: 'AUTH' }),
    ]);
  });
});

describe('socialImageHostFrom', () => {
  it('sin bucket no hay host: el compositor bloquea y nada se publica', () => {
    expect(socialImageHostFrom({})).toBeUndefined();
  });

  it('con el bucket del stack sube al bucket privado', () => {
    const host = socialImageHostFrom({
      SOCIAL_BUCKET: 'tracks365-social-123-us-east-1',
      SOCIAL_IMAGE_PREFIX: 'social/',
      AWS_REGION: 'us-east-1',
    });
    expect(host).toBeInstanceOf(S3SocialImageHost);
  });
});

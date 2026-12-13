import { describe, expect, it, vi } from 'vitest';
import { RECONCILE_WAIT_MS } from '../../src/social/reconcile.ts';
import { distributeDue } from '../../src/social/run.ts';
import { InMemoryDistributionStore } from '../../src/social/store.ts';
import { SocialRequestError } from '../../src/social/types.ts';
import { preparedTrack } from '../support/music.ts';
import { fakeClient, fakeComposer, NOTE_EN } from '../support/social.ts';

function world(nowIso = '2027-01-02T13:00:00Z') {
  let now = new Date(nowIso);
  const store = new InMemoryDistributionStore();
  const clients = {
    instagram: fakeClient('instagram'),
    threads: fakeClient('threads'),
    facebook: fakeClient('facebook'),
  };
  const repository = {
    getByDate: vi.fn(async (date: string) =>
      date <= '2027-01-02' ? preparedTrack(date, 1, { descriptionEn: NOTE_EN }) : null,
    ),
  };
  return {
    store,
    clients,
    deps: {
      now: () => now,
      store,
      composer: fakeComposer(),
      repository,
      extras: { listExtras: vi.fn(async () => []) },
      clients: [clients.instagram, clients.threads, clients.facebook],
    },
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
  };
}

describe('distributeDue', () => {
  it('publica la edición del día en los tres canales', async () => {
    const w = world();
    const results = await distributeDue(w.deps);
    expect(results.map((r) => [r.key, r.channel, r.status])).toEqual([
      ['2027-01-02', 'instagram', 'POSTED'],
      ['2027-01-02', 'threads', 'POSTED'],
      ['2027-01-02', 'facebook', 'POSTED'],
    ]);
  });

  it('volver a correr no duplica nada', async () => {
    const w = world();
    await distributeDue(w.deps);
    await distributeDue(w.deps);
    for (const client of Object.values(w.clients)) expect(client.published).toHaveLength(1);
  });

  it('un canal que falla no frena a los demás ni bloquea la siguiente corrida', async () => {
    const w = world();
    w.clients.instagram.next(() => {
      throw new TypeError('crash');
    });
    w.clients.threads.next(() => {
      throw new SocialRequestError('AUTH', { status: 401, beforeWrite: true });
    });
    const results = await distributeDue(w.deps);
    expect(results.map((r) => [r.channel, r.status])).toEqual([
      ['instagram', 'FAILED'],
      ['threads', 'RETRYABLE'],
      ['facebook', 'POSTED'],
    ]);
    w.advance(RECONCILE_WAIT_MS);
    const second = await distributeDue(w.deps);
    expect(second.map((r) => [r.channel, r.status])).toEqual([
      ['instagram', 'POSTED'],
      ['threads', 'POSTED'],
      ['facebook', 'POSTED'],
    ]);
    expect(w.clients.facebook.publishCalls).toBe(1);
  });

  it('un fallo del compositor en un canal queda aislado', async () => {
    const w = world();
    const compose = w.deps.composer.compose.bind(w.deps.composer);
    w.deps.composer.compose = (edition, channel) =>
      channel === 'facebook' ? Promise.reject(new Error('render')) : compose(edition, channel);
    const results = await distributeDue(w.deps);
    expect(results.map((r) => r.status)).toEqual(['POSTED', 'POSTED', 'FAILED']);
  });

  it('reconcilia un resultado ambiguo en la corrida siguiente sin reenviar', async () => {
    const w = world();
    w.clients.threads.next((post) => {
      w.clients.threads.land(post);
      throw new SocialRequestError('AMBIGUOUS');
    });
    await distributeDue(w.deps);
    w.advance(RECONCILE_WAIT_MS);
    const results = await distributeDue(w.deps);
    expect(results.find((r) => r.channel === 'threads')).toMatchObject({
      status: 'POSTED',
      postId: 'threads-1',
    });
    expect(w.clients.threads.publishCalls).toBe(1);
  });

  it('una edición incompleta queda bloqueada en cada canal sin llamar a Meta', async () => {
    const w = world();
    w.deps.repository.getByDate.mockResolvedValue(
      preparedTrack('2027-01-02', 1, { descriptionEn: undefined }),
    );
    const results = await distributeDue(w.deps);
    expect(results.map((r) => r.status)).toEqual(['BLOCKED', 'BLOCKED', 'BLOCKED']);
    expect(results[0]).toMatchObject({ reason: 'EDITION_INVALID_ENGLISH_NOTE' });
    expect(Object.values(w.clients).every((c) => c.publishCalls === 0)).toBe(true);
  });

  it('una edición bloqueada se publica cuando se corrige', async () => {
    const w = world();
    const good = await w.deps.repository.getByDate('2027-01-02');
    w.deps.repository.getByDate.mockResolvedValueOnce({ ...good!, descriptionEn: undefined });
    await distributeDue(w.deps);
    const results = await distributeDue(w.deps);
    expect(results.map((r) => r.status)).toEqual(['POSTED', 'POSTED', 'POSTED']);
  });

  it('solo publica en los canales habilitados', async () => {
    const w = world();
    const results = await distributeDue({ ...w.deps, clients: [w.clients.threads] });
    expect(results.map((r) => r.channel)).toEqual(['threads']);
    expect(
      await w.store.read({ scope: 'official', key: '2027-01-02', channel: 'instagram' }),
    ).toBeUndefined();
  });

  it('una falla al leer las ediciones no escribe nada', async () => {
    const w = world();
    w.deps.extras.listExtras.mockRejectedValue(new Error('dynamo'));
    await expect(distributeDue(w.deps)).rejects.toThrow('dynamo');
    expect(await w.store.list('official')).toEqual([]);
  });
});

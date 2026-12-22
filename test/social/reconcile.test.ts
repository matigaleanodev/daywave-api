import { describe, expect, it } from 'vitest';
import { publishToChannel } from '../../src/social/distribute.ts';
import { reconcileChannel, RECONCILE_WAIT_MS } from '../../src/social/reconcile.ts';
import { InMemoryDistributionStore } from '../../src/social/store.ts';
import { SocialRequestError } from '../../src/social/types.ts';
import { fakeClient, fakeComposer, socialEdition } from '../support/social.ts';

const ref = { scope: 'official', key: '2027-01-02', channel: 'threads' } as const;
const start = Date.parse('2027-01-02T12:00:00Z');

function setup() {
  let now = new Date(start);
  const store = new InMemoryDistributionStore();
  const client = fakeClient('threads');
  const deps = { now: () => now, store, composer: fakeComposer() };
  return {
    deps,
    store,
    client,
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
  };
}

async function ambiguous(world: ReturnType<typeof setup>, landed: boolean) {
  world.client.next((post) => {
    if (landed) world.client.land(post);
    throw new SocialRequestError('AMBIGUOUS');
  });
  await publishToChannel(world.deps, world.client, socialEdition(), 'official');
}

describe('reconcileChannel', () => {
  it('no consulta mientras la reserva puede seguir enviando', async () => {
    const world = setup();
    await ambiguous(world, true);
    world.advance(RECONCILE_WAIT_MS - 1);
    await expect(
      reconcileChannel(world.deps, world.client, socialEdition(), 'official'),
    ).resolves.toMatchObject({ status: 'UNKNOWN' });
    expect(world.client.findCalls).toBe(0);
  });

  it('un resultado ambiguo que sí se publicó pasa a POSTED sin reenviar', async () => {
    const world = setup();
    await ambiguous(world, true);
    world.advance(RECONCILE_WAIT_MS);
    await expect(
      reconcileChannel(world.deps, world.client, socialEdition(), 'official'),
    ).resolves.toMatchObject({ status: 'POSTED', postId: 'threads-1' });
    await publishToChannel(world.deps, world.client, socialEdition(), 'official');
    expect(world.client.publishCalls).toBe(1);
    expect(world.client.published).toHaveLength(1);
  });

  it('reconoce una publicación hecha con el enlace del dominio anterior', async () => {
    const world = setup();
    world.client.next((post) => {
      world.client.land({
        ...post,
        text: post.text.replace('https://daywave.club/', 'https://daywave.matiasgaleano.dev/'),
      });
      throw new SocialRequestError('AMBIGUOUS');
    });
    await publishToChannel(world.deps, world.client, socialEdition(), 'official');
    world.advance(RECONCILE_WAIT_MS);
    await expect(
      reconcileChannel(world.deps, world.client, socialEdition(), 'official'),
    ).resolves.toMatchObject({ status: 'POSTED', postId: 'threads-1' });
    expect(world.client.published).toHaveLength(1);
  });

  it('si no se publicó queda reintentable y el siguiente intento publica una sola vez', async () => {
    const world = setup();
    await ambiguous(world, false);
    world.advance(RECONCILE_WAIT_MS);
    await expect(
      reconcileChannel(world.deps, world.client, socialEdition(), 'official'),
    ).resolves.toMatchObject({ status: 'RETRYABLE', reason: 'RECONCILED_ABSENT' });
    await publishToChannel(world.deps, world.client, socialEdition(), 'official');
    expect(world.client.published).toHaveLength(1);
    expect(await world.store.read(ref)).toMatchObject({ status: 'POSTED', attempts: 2 });
  });

  it('recupera una reserva abandonada por una caída', async () => {
    const world = setup();
    world.client.next((post) => {
      world.client.land(post);
      throw new TypeError('Lambda timeout');
    });
    await expect(
      publishToChannel(world.deps, world.client, socialEdition(), 'official'),
    ).rejects.toThrow();
    world.advance(RECONCILE_WAIT_MS);
    await expect(
      reconcileChannel(world.deps, world.client, socialEdition(), 'official'),
    ).resolves.toMatchObject({ status: 'POSTED', postId: 'threads-1' });
  });

  it('busca desde antes de la primera reserva', async () => {
    const world = setup();
    await ambiguous(world, false);
    world.advance(RECONCILE_WAIT_MS);
    let since = '';
    world.client.findPublished = async (_permalink: string, from: string) => {
      since = from;
      return null;
    };
    await reconcileChannel(world.deps, world.client, socialEdition(), 'official');
    expect(Date.parse(since)).toBeLessThan(start);
  });

  it('si la búsqueda falla conserva el estado para el próximo intento', async () => {
    const world = setup();
    await ambiguous(world, true);
    world.advance(RECONCILE_WAIT_MS);
    const diagnostic = { code: 4, message: 'Application request limit reached' };
    world.client.findImpl = () =>
      Promise.reject(new SocialRequestError('RATE_LIMIT', { diagnostic }));
    await expect(
      reconcileChannel(world.deps, world.client, socialEdition(), 'official'),
    ).resolves.toMatchObject({
      status: 'UNKNOWN',
      reconcileError: 'RATE_LIMIT',
      reconcileDiagnostic: diagnostic,
    });
    expect(await world.store.read(ref)).toMatchObject({ status: 'UNKNOWN' });
  });

  it('no toca otros estados', async () => {
    const world = setup();
    await publishToChannel(world.deps, world.client, socialEdition(), 'official');
    world.advance(RECONCILE_WAIT_MS);
    await expect(
      reconcileChannel(world.deps, world.client, socialEdition(), 'official'),
    ).resolves.toMatchObject({ status: 'POSTED' });
    expect(world.client.findCalls).toBe(0);
  });
});

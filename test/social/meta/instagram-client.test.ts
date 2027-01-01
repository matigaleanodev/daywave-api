import { describe, expect, it, vi } from 'vitest';
import { createGraphClient } from '../../../src/social/meta/graph.ts';
import { createInstagramClient } from '../../../src/social/meta/instagram-client.ts';
import { createSimulatedGraph, graphError } from '../../../src/social/meta/simulated-graph.ts';

const MARKER = 'daywave.app/en/2027/01/01';
const post = {
  imageUrl: 'https://media.example.com/social/2027-01-01/instagram.jpg?X-Amz-Signature=abc',
  caption: `Day 1 · Under the Bridge — Red Hot Chili Peppers\n${MARKER}`,
  altText: 'Daywave card for January 1, 2027',
};

function setup(options: Parameters<typeof createSimulatedGraph>[0] = {}) {
  let clock = Date.parse('2027-01-01T12:00:00Z');
  const meta = createSimulatedGraph({ now: () => clock, ...options });
  const sleep = vi.fn(async (ms: number) => {
    clock += ms;
  });
  const graph = createGraphClient({ accessToken: meta.token, fetch: meta.fetch, now: () => clock });
  const client = createInstagramClient({
    graph,
    instagramUserId: meta.instagram.id,
    expectedUsername: meta.instagram.username,
    sleep,
    now: () => clock,
  });
  return {
    meta,
    client,
    sleep,
    advance: (ms: number) => (clock += ms),
    at: () => clock,
    now: () => clock,
    deadline: () => clock + 90_000,
  };
}

describe('Instagram client', () => {
  it('crea el contenedor, espera FINISHED y publica una sola vez', async () => {
    const { meta, client, deadline } = setup({ containerPolls: 3 });
    const onContainer = vi.fn(async () => undefined);
    const result = await client.publish(post, { deadline: deadline(), onContainer });

    expect(result.postId).toBe(meta.media[0]!.id);
    expect(result.permalink).toBe(meta.media[0]!.permalink);
    expect(meta.media).toHaveLength(1);
    expect(meta.media[0]).toMatchObject({ caption: post.caption, altText: post.altText });
    expect(onContainer).toHaveBeenCalledWith(meta.media[0]!.containerId);
    expect(meta.writes().map((request) => request.path)).toEqual([
      `/${meta.instagram.id}/media`,
      `/${meta.instagram.id}/media_publish`,
    ]);
    expect(meta.requests[0]!.path).toBe(`/${meta.instagram.id}`);
  });

  it('por defecto verifica la cuenta oficial daywave365', async () => {
    const meta = createSimulatedGraph({
      instagram: { id: '17841400000000009', username: 'Daywave365' },
    });
    const client = createInstagramClient({
      graph: createGraphClient({ accessToken: meta.token, fetch: meta.fetch }),
      instagramUserId: meta.instagram.id,
    });
    await expect(client.verifyIdentity()).resolves.toBe('Daywave365');
    const other = createInstagramClient({
      graph: createGraphClient({ accessToken: meta.token, fetch: createSimulatedGraph().fetch }),
      instagramUserId: '17841400000000001',
    });
    await expect(other.verifyIdentity()).rejects.toMatchObject({ reason: 'AUTH' });
  });

  it('no publica si el token corresponde a otra cuenta', async () => {
    const { meta, deadline, now } = setup();
    const client = createInstagramClient({
      // El mismo reloj simulado que el plazo: con el reloj real, el plazo ya habría vencido.
      graph: createGraphClient({ accessToken: meta.token, fetch: meta.fetch, now }),
      instagramUserId: meta.instagram.id,
      expectedUsername: 'otra.cuenta',
      now,
    });
    await expect(client.publish(post, { deadline: deadline() })).rejects.toMatchObject({
      reason: 'AUTH',
      beforeWrite: true,
    });
    expect(meta.writes()).toHaveLength(0);
  });

  it.each([
    ['caption de más de 2200 caracteres', { caption: `${MARKER} ${'a'.repeat(2200)}` }],
    ['más de 30 hashtags', { caption: `${MARKER} ${'#a '.repeat(31)}` }],
    ['más de 20 menciones', { caption: `${MARKER} ${'@a '.repeat(21)}` }],
    ['texto alternativo de más de 1000', { altText: 'a'.repeat(1001) }],
    ['imagen sin https', { imageUrl: 'http://media.example.com/a.jpg' }],
  ])('rechaza localmente %s sin llamar a Meta', async (_name, change) => {
    const { meta, client, deadline } = setup();
    await expect(
      client.publish({ ...post, ...change }, { deadline: deadline() }),
    ).rejects.toMatchObject({
      reason: 'REJECTED',
      beforeWrite: true,
    });
    expect(meta.requests).toHaveLength(0);
  });

  it('respeta el cupo de publicaciones antes de crear el contenedor', async () => {
    const { meta, client, deadline } = setup({ quotaTotal: 1 });
    await client.publish(post, { deadline: deadline() });
    await expect(client.publish(post, { deadline: deadline() })).rejects.toMatchObject({
      reason: 'PUBLISH_LIMIT',
      beforeWrite: true,
    });
    expect(meta.writes()).toHaveLength(2);
  });

  it('un contenedor con error o que no termina a tiempo no llega a publicarse', async () => {
    const failing = setup({ containerPolls: 100 });
    const promise = failing.client.publish(post, {
      deadline: failing.deadline(),
      onContainer: async (id) => failing.meta.failContainer(id),
    });
    await expect(promise).rejects.toMatchObject({ reason: 'MEDIA', beforeWrite: true });

    const slow = setup({ containerPolls: 100 });
    await expect(slow.client.publish(post, { deadline: slow.deadline() })).rejects.toMatchObject({
      reason: 'TRANSIENT',
      beforeWrite: true,
    });
    expect(slow.meta.writes().map((request) => request.path)).toEqual([
      `/${slow.meta.instagram.id}/media`,
    ]);
    expect(slow.at()).toBeLessThanOrEqual(slow.deadline());
  });

  it('una falla de onContainer corta antes de publicar', async () => {
    const { meta, client, deadline } = setup();
    await expect(
      client.publish(post, {
        deadline: deadline(),
        onContainer: async () => {
          throw new Error('store down');
        },
      }),
    ).rejects.toThrow('store down');
    expect(meta.media).toHaveLength(0);
  });

  it('un corte después de media_publish es ambiguo e informa el contenedor', async () => {
    const { meta, client, deadline } = setup();
    meta.failNext((request) => request.path.endsWith('/media_publish'), { kind: 'network-after' });
    const error = await client.publish(post, { deadline: deadline() }).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: 'AMBIGUOUS', beforeWrite: false });
    expect((error as { containerId?: string }).containerId).toBe(meta.media[0]!.containerId);
    expect(meta.media).toHaveLength(1);
  });

  it('si no consigue el permalink igual devuelve el ID publicado', async () => {
    const { meta, client, deadline } = setup();
    meta.failNext((request) => request.method === 'GET' && /^\/1792/.test(request.path), {
      kind: 'response',
      ...graphError(2),
    });
    const result = await client.publish(post, { deadline: deadline() });
    expect(result).toEqual({ postId: meta.media[0]!.id });
  });

  describe('reconciliación', () => {
    it('con el contenedor sin publicar responde ABSENT sin recorrer el perfil', async () => {
      const { meta, client, deadline } = setup({ containerPolls: 100 });
      let containerId = '';
      await client
        .publish(post, { deadline: deadline(), onContainer: async (id) => void (containerId = id) })
        .catch(() => undefined);
      const before = meta.requests.length;
      await expect(
        client.reconcile({ since: new Date('2027-01-01T00:00:00Z'), marker: MARKER, containerId }),
      ).resolves.toEqual({ status: 'ABSENT' });
      expect(meta.requests.slice(before).map((request) => request.path)).toEqual([
        `/${containerId}`,
      ]);
    });

    it('encuentra la publicación ambigua por el contenedor y el marcador', async () => {
      const { meta, client, deadline, advance } = setup();
      meta.failNext((request) => request.path.endsWith('/media_publish'), {
        kind: 'network-after',
      });
      const error = (await client
        .publish(post, { deadline: deadline() })
        .catch((e: unknown) => e)) as {
        containerId: string;
      };
      advance(15 * 60_000);
      await expect(
        client.reconcile({
          since: new Date('2027-01-01T00:00:00Z'),
          marker: MARKER,
          containerId: error.containerId,
        }),
      ).resolves.toEqual({
        status: 'PUBLISHED',
        postId: meta.media[0]!.id,
        permalink: meta.media[0]!.permalink,
      });
    });

    it('sin contenedor recorre todas las páginas y detecta duplicados', async () => {
      const { meta, client, deadline, advance } = setup({ quotaTotal: 100 });
      for (let index = 0; index < 60; index += 1) {
        await client.publish(
          { ...post, caption: index === 3 || index === 40 ? post.caption : `otra ${index}` },
          { deadline: deadline() },
        );
        advance(60_000);
      }
      const result = await client.reconcile({
        since: new Date('2027-01-01T00:00:00Z'),
        marker: MARKER,
      });
      const matches = meta.media.filter((item) => item.caption.includes(MARKER));
      expect(result).toEqual({
        status: 'PUBLISHED',
        postId: matches[0]!.id,
        permalink: matches[0]!.permalink,
        duplicates: [matches[1]!.id],
      });
    });

    it('publicado según el contenedor pero sin encontrarlo no se da por ausente', async () => {
      const { meta, client, deadline } = setup();
      await client.publish(post, { deadline: deadline() });
      meta.media[0]!.caption = 'editado a mano';
      await expect(
        client.reconcile({
          since: new Date('2027-01-01T00:00:00Z'),
          marker: MARKER,
          containerId: meta.media[0]!.containerId,
        }),
      ).rejects.toMatchObject({ reason: 'AMBIGUOUS' });
    });

    it('rechaza un marcador demasiado corto', async () => {
      const { client } = setup();
      await expect(client.reconcile({ since: new Date(), marker: 'day' })).rejects.toThrow();
    });
  });

  it('la verificación de conexión informa cuenta y cupo sin escribir', async () => {
    const { meta, client } = setup();
    await expect(client.check()).resolves.toEqual({
      instagramUserId: meta.instagram.id,
      username: meta.instagram.username,
      quotaUsage: 0,
      quotaTotal: 50,
    });
    expect(meta.writes()).toHaveLength(0);
  });
});

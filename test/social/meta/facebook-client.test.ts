import { describe, expect, it } from 'vitest';
import { createGraphClient } from '../../../src/social/meta/graph.ts';
import { createFacebookPageClient } from '../../../src/social/meta/facebook-client.ts';
import { createSimulatedGraph, graphError } from '../../../src/social/meta/simulated-graph.ts';

const MARKER = 'daywave.app/en/2027/01/01';
const post = {
  imageUrl: 'https://media.example.com/social/2027-01-01/facebook.jpg',
  caption: `Day 1 · Under the Bridge — Red Hot Chili Peppers\n${MARKER}`,
  altText: 'Daywave card for January 1, 2027',
};

function setup() {
  let clock = Date.parse('2027-01-01T12:00:00Z');
  const meta = createSimulatedGraph({ now: () => clock });
  const graph = createGraphClient({ accessToken: meta.token, fetch: meta.fetch, now: () => clock });
  const client = createFacebookPageClient({ graph, pageId: meta.page.id });
  return {
    meta,
    client,
    now: () => clock,
    advance: (ms: number) => (clock += ms),
    deadline: () => clock + 60_000,
  };
}

describe('Facebook Page client', () => {
  it('publica la foto con texto y alternativo en una sola escritura', async () => {
    const { meta, client, deadline } = setup();
    const result = await client.publish(post, { deadline: deadline() });
    const created = meta.posts[0]!;
    expect(result).toEqual({
      postId: created.id,
      photoId: created.photoId,
      permalink: `https://www.facebook.com/${created.id}`,
    });
    expect(created).toMatchObject({
      message: post.caption,
      url: post.imageUrl,
      altText: post.altText,
    });
    expect(meta.writes()).toEqual([
      {
        method: 'POST',
        path: `/${meta.page.id}/photos`,
        params: {
          url: post.imageUrl,
          caption: post.caption,
          alt_text_custom: post.altText,
          published: 'true',
        },
      },
    ]);
  });

  it('no publica si el token no ve la página configurada', async () => {
    const { meta, deadline, now } = setup();
    const client = createFacebookPageClient({
      // El mismo reloj simulado que el plazo: con el reloj real, el plazo ya habría vencido.
      graph: createGraphClient({ accessToken: 'otro', fetch: meta.fetch, now }),
      pageId: meta.page.id,
    });
    await expect(client.publish(post, { deadline: deadline() })).rejects.toMatchObject({
      reason: 'AUTH',
      beforeWrite: true,
    });
    expect(meta.writes()).toHaveLength(0);
  });

  it('un corte después del POST es ambiguo y la reconciliación lo encuentra', async () => {
    const { meta, client, deadline, advance } = setup();
    meta.failNext((request) => request.path.endsWith('/photos'), { kind: 'network-after' });
    await expect(client.publish(post, { deadline: deadline() })).rejects.toMatchObject({
      reason: 'AMBIGUOUS',
      beforeWrite: false,
    });
    advance(15 * 60_000);
    await expect(
      client.reconcile({ since: new Date('2027-01-01T00:00:00Z'), marker: MARKER }),
    ).resolves.toEqual({
      status: 'PUBLISHED',
      postId: meta.posts[0]!.id,
      permalink: `https://www.facebook.com/${meta.posts[0]!.id}`,
    });
  });

  it('un corte antes de que llegue a Meta se reconcilia como ausente', async () => {
    const { meta, client, deadline } = setup();
    meta.failNext((request) => request.path.endsWith('/photos'), { kind: 'network-before' });
    await expect(client.publish(post, { deadline: deadline() })).rejects.toMatchObject({
      reason: 'AMBIGUOUS',
    });
    await expect(
      client.reconcile({ since: new Date('2027-01-01T00:00:00Z'), marker: MARKER }),
    ).resolves.toEqual({ status: 'ABSENT' });
  });

  it('una respuesta 200 sin post_id es ambigua', async () => {
    const { meta, client, deadline } = setup();
    meta.failNext((request) => request.path.endsWith('/photos'), {
      kind: 'response',
      status: 200,
      body: { id: '1' },
    });
    await expect(client.publish(post, { deadline: deadline() })).rejects.toMatchObject({
      reason: 'AMBIGUOUS',
      beforeWrite: false,
    });
  });

  it('un rechazo de Meta es definitivo y seguro', async () => {
    const { meta, client, deadline } = setup();
    meta.failNext((request) => request.path.endsWith('/photos'), {
      kind: 'response',
      ...graphError(368),
    });
    await expect(client.publish(post, { deadline: deadline() })).rejects.toMatchObject({
      reason: 'RESTRICTED',
      beforeWrite: true,
    });
  });

  it('recorre páginas de published_posts y detecta duplicados', async () => {
    const { meta, client, deadline, advance } = setup();
    for (let index = 0; index < 130; index += 1) {
      await client.publish(
        { ...post, caption: index === 5 || index === 120 ? post.caption : `otra ${index}` },
        { deadline: deadline() },
      );
      advance(60_000);
    }
    const matches = meta.posts.filter((item) => item.message.includes(MARKER));
    await expect(
      client.reconcile({ since: new Date('2027-01-01T00:00:00Z'), marker: MARKER }),
    ).resolves.toEqual({
      status: 'PUBLISHED',
      postId: matches[0]!.id,
      permalink: `https://www.facebook.com/${matches[0]!.id}`,
      duplicates: [matches[1]!.id],
    });
  });

  it('no atribuye una publicación con un marcador que solo comparte el prefijo', async () => {
    const { client, deadline } = setup();
    await client.publish(
      { ...post, caption: `Other edition ${MARKER}-long` },
      { deadline: deadline() },
    );
    await expect(
      client.reconcile({ since: new Date('2027-01-01T00:00:00Z'), marker: MARKER }),
    ).resolves.toEqual({ status: 'ABSENT' });
  });

  it('la verificación informa la página y la cuenta de Instagram vinculada', async () => {
    const { meta, client } = setup();
    await expect(client.check()).resolves.toEqual({
      pageId: meta.page.id,
      name: meta.page.name,
      linkedInstagram: { id: meta.instagram.id, username: meta.instagram.username },
    });
    expect(meta.writes()).toHaveLength(0);
  });
});

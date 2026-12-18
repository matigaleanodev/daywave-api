import { describe, expect, it } from 'vitest';
import { publishToChannel } from '../../../src/social/distribute.ts';
import { createGraphClient } from '../../../src/social/meta/graph.ts';
import {
  createFacebookChannel,
  createInstagramChannel,
} from '../../../src/social/meta/channels.ts';
import { createSimulatedGraph, graphError } from '../../../src/social/meta/simulated-graph.ts';
import { reconcileChannel } from '../../../src/social/reconcile.ts';
import { InMemoryDistributionStore } from '../../../src/social/store.ts';
import { SocialRequestError } from '../../../src/social/types.ts';
import { fakeComposer, socialEdition } from '../../support/social.ts';

function world() {
  let clock = Date.parse('2027-01-02T12:00:00Z');
  const meta = createSimulatedGraph({ now: () => clock });
  const graph = createGraphClient({ accessToken: meta.token, fetch: meta.fetch, now: () => clock });
  const instagram = createInstagramChannel({
    graph,
    instagramUserId: meta.instagram.id,
    expectedUsername: meta.instagram.username,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
  });
  const facebook = createFacebookChannel({ graph, pageId: meta.page.id });
  const store = new InMemoryDistributionStore();
  const composer = fakeComposer();
  const deps = { now: () => new Date(clock), store, composer };
  return {
    meta,
    instagram,
    facebook,
    store,
    deps,
    advance: (ms: number) => (clock += ms),
  };
}

const post = {
  text: 'Song · Artist\nhttps://daywave.matiasgaleano.dev/en/tracks/2027-01-02',
  image: { url: 'https://img.test/a.jpg', alt: 'Song' },
};

describe('canales de Meta sobre el puerto SocialChannelClient', () => {
  it.each(['instagram', 'facebook'] as const)(
    '%s: un corte después de publicar queda UNKNOWN y la reconciliación lo cierra sin duplicar',
    async (channel) => {
      const { meta, deps, store, advance, ...clients } = world();
      const client = clients[channel];
      const path = channel === 'instagram' ? '/media_publish' : '/photos';
      meta.failNext((request) => request.path.endsWith(path), { kind: 'network-after' });

      const edition = socialEdition();
      const first = await publishToChannel(deps, client, edition, 'official');
      expect(first).toMatchObject({ status: 'UNKNOWN', reason: 'AMBIGUOUS' });

      // Otra corrida antes de reconciliar no reenvía.
      await publishToChannel(deps, client, edition, 'official');
      advance(16 * 60_000);
      const reconciled = await reconcileChannel(deps, client, edition, 'official');
      const published = channel === 'instagram' ? meta.media : meta.posts;
      expect(published).toHaveLength(1);
      expect(reconciled).toMatchObject({ status: 'POSTED', postId: published[0]!.id });
      expect(await store.read({ scope: 'official', key: edition.key, channel })).toMatchObject({
        status: 'POSTED',
      });
    },
  );

  it.each(['instagram', 'facebook'] as const)(
    '%s: un fallo antes de llegar a Meta reconcilia ausente y el reintento publica una vez',
    async (channel) => {
      const { meta, deps, advance, ...clients } = world();
      const client = clients[channel];
      const path = channel === 'instagram' ? '/media_publish' : '/photos';
      meta.failNext((request) => request.path.endsWith(path), { kind: 'network-before' });
      const edition = socialEdition();
      await publishToChannel(deps, client, edition, 'official');
      advance(16 * 60_000);
      await expect(reconcileChannel(deps, client, edition, 'official')).resolves.toMatchObject({
        status: 'RETRYABLE',
        reason: 'RECONCILED_ABSENT',
      });
      await expect(publishToChannel(deps, client, edition, 'official')).resolves.toMatchObject({
        status: 'POSTED',
      });
      expect(channel === 'instagram' ? meta.media : meta.posts).toHaveLength(1);
    },
  );

  it('un fallo de Instagram no toca Facebook', async () => {
    const { meta, deps, instagram, facebook } = world();
    meta.failNext((request) => request.path.endsWith('/media'), {
      kind: 'response',
      ...graphError(190, { subcode: 463 }),
    });
    const edition = socialEdition();
    const results = [
      await publishToChannel(deps, instagram, edition, 'official'),
      await publishToChannel(deps, facebook, edition, 'official'),
    ];
    expect(results.map((result) => result.status)).toEqual(['RETRYABLE', 'POSTED']);
    expect(meta.media).toHaveLength(0);
    expect(meta.posts).toHaveLength(1);
  });

  it.each([
    [graphError(80001), 'RATE_LIMIT', true],
    [graphError(9, { subcode: 2207042 }), 'RATE_LIMIT', true],
    [graphError(36003, { subcode: 2207009 }), 'REJECTED', true],
    [graphError(9004, { subcode: 2207052 }), 'UNAVAILABLE', true],
    [graphError(368), 'REJECTED', true],
    [graphError(506), 'AMBIGUOUS', false],
    [graphError(2), 'AMBIGUOUS', false],
  ])('traduce %j al contrato', async ({ status, body }, reason, beforeWrite) => {
    const { meta, facebook } = world();
    meta.failNext((request) => request.path.endsWith('/photos'), {
      kind: 'response',
      status,
      body,
    });
    const error = await facebook.publish(post, { deadline: Infinity }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SocialRequestError);
    expect(error).toMatchObject({ reason, beforeWrite });
  });

  it('informa retryAt en segundos cuando Meta da el tiempo de espera', async () => {
    const { meta, facebook } = world();
    meta.failNext((request) => request.path.endsWith('/photos'), {
      kind: 'response',
      ...graphError(80001),
      headers: {
        'x-business-use-case-usage': JSON.stringify({
          '1': [{ type: 'pages', estimated_time_to_regain_access: 30 }],
        }),
      },
    });
    const error = (await facebook
      .publish(post, { deadline: Infinity })
      .catch((e: unknown) => e)) as SocialRequestError;
    expect(error.retryAt).toBe(Date.parse('2027-01-02T12:30:00Z') / 1000);
  });

  it('el plazo vencido no crea contenedor y se informa como reserva vencida', async () => {
    const { meta, instagram } = world();
    await expect(
      instagram.publish(post, { deadline: Date.parse('2027-01-02T11:00:00Z') }),
    ).rejects.toMatchObject({ reason: 'RESERVATION_EXPIRED', beforeWrite: true });
    expect(meta.writes()).toHaveLength(0);
  });

  it('check de solo lectura en ambos canales', async () => {
    const { meta, instagram, facebook } = world();
    await expect(instagram.check()).resolves.toEqual({
      accountId: meta.instagram.id,
      username: meta.instagram.username,
    });
    await expect(facebook.check()).resolves.toEqual({
      accountId: meta.page.id,
      username: meta.page.name,
    });
    expect(meta.writes()).toHaveLength(0);
  });

  it('check de Facebook falla si la página no tiene la cuenta de Instagram esperada', async () => {
    const { meta, graph } = (() => {
      const w = world();
      return {
        meta: w.meta,
        graph: createGraphClient({ accessToken: w.meta.token, fetch: w.meta.fetch }),
      };
    })();
    const facebook = createFacebookChannel({ graph, pageId: meta.page.id, instagramUserId: '1' });
    await expect(facebook.check()).rejects.toMatchObject({ reason: 'AUTH' });
  });

  it('un rechazo de Facebook guarda código, subcódigo y mensaje sin credenciales ni URLs', async () => {
    const { meta, deps, facebook, store } = world();
    meta.failNext((request) => request.path.endsWith('/photos'), {
      kind: 'response',
      ...graphError(200, {
        subcode: 1815,
        status: 403,
        message: `(#200) Requires pages_manage_posts. Bearer EAAB${'x1Y2z3'.repeat(12)} https://s3.test/a.jpg?X-Amz-Signature=abc`,
      }),
    });
    const edition = socialEdition();
    const result = await publishToChannel(deps, facebook, edition, 'official');
    expect(result).toMatchObject({ status: 'RETRYABLE', reason: 'AUTH', httpStatus: 403 });
    const record = await store.read({ scope: 'official', key: edition.key, channel: 'facebook' });
    expect(record?.diagnostic).toMatchObject({
      operation: 'POST {id}/photos',
      code: 200,
      subcode: 1815,
      type: 'OAuthException',
      fbtraceId: 'ASIMULATEDTRACE',
    });
    const text = JSON.stringify(record);
    expect(text).toContain('Requires pages_manage_posts');
    expect(text).not.toMatch(/EAAB|X-Amz|https?:\/\/|Signature/);
  });
});

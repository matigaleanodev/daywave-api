import { describe, expect, it } from 'vitest';
import { publishToChannel, RESERVATION_MS } from '../../src/social/distribute.ts';
import { InMemoryDistributionStore } from '../../src/social/store.ts';
import { SocialRequestError, type SocialPost } from '../../src/social/types.ts';
import { fakeClient, fakeComposer, socialEdition } from '../support/social.ts';

const at = (iso: string) => () => new Date(iso);

function setup(now = at('2027-01-02T12:00:00Z')) {
  const store = new InMemoryDistributionStore();
  const composer = fakeComposer();
  const client = fakeClient('instagram');
  return { deps: { now, store, composer }, client, store, composer };
}

const ref = { scope: 'official', key: '2027-01-02', channel: 'instagram' } as const;

describe('publishToChannel', () => {
  it('publica y registra POSTED con el identificador devuelto', async () => {
    const { deps, client, store } = setup();
    const result = await publishToChannel(deps, client, socialEdition(), 'official');
    expect(result).toMatchObject({ status: 'POSTED', postId: 'instagram-1' });
    expect(await store.read(ref)).toMatchObject({
      status: 'POSTED',
      postId: 'instagram-1',
      permalink: 'https://instagram.test/p/instagram-1',
      attempts: 1,
    });
  });

  it('no reserva ni publica si componer la imagen cruza el cierre editorial', async () => {
    let now = new Date('2027-01-03T11:59:59Z');
    const { deps, client, composer, store } = setup(() => now);
    deps.composer = {
      async compose(edition, channel) {
        now = new Date('2027-01-03T12:00:00Z');
        return composer.compose(edition, channel);
      },
      calls: composer.calls,
    };
    await publishToChannel(
      deps,
      client,
      socialEdition(),
      'official',
      Date.parse('2027-01-03T12:00:00Z'),
    );
    expect(client.publishCalls).toBe(0);
    expect(await store.read(ref)).toBeUndefined();
  });

  it('publica una sola vez con dos ejecuciones concurrentes', async () => {
    const { deps, client } = setup();
    const results = await Promise.all([
      publishToChannel(deps, client, socialEdition(), 'official'),
      publishToChannel(deps, client, socialEdition(), 'official'),
    ]);
    expect(client.publishCalls).toBe(1);
    expect(results.map((r) => r.status).sort()).toEqual(['POSTED', 'RESERVED']);
  });

  it('no vuelve a publicar una edición ya publicada', async () => {
    const { deps, client } = setup();
    await publishToChannel(deps, client, socialEdition(), 'official');
    await expect(
      publishToChannel(deps, client, socialEdition(), 'official'),
    ).resolves.toMatchObject({ status: 'POSTED' });
    expect(client.publishCalls).toBe(1);
  });

  it('deja un resultado ambiguo en UNKNOWN y nunca reenvía', async () => {
    const { deps, client, store } = setup();
    client.next((post) => {
      client.land(post);
      throw new SocialRequestError('AMBIGUOUS', { status: 502 });
    });
    await publishToChannel(deps, client, socialEdition(), 'official');
    await publishToChannel(deps, client, socialEdition(), 'official');
    expect(client.publishCalls).toBe(1);
    expect(await store.read(ref)).toMatchObject({
      status: 'UNKNOWN',
      reason: 'AMBIGUOUS',
      httpStatus: 502,
    });
  });

  it('un fallo ambiguo antes de escribir queda reintentable', async () => {
    const { deps, client, store } = setup();
    client.next(() => {
      throw new SocialRequestError('AMBIGUOUS', { beforeWrite: true });
    });
    await publishToChannel(deps, client, socialEdition(), 'official');
    expect(await store.read(ref)).toMatchObject({ status: 'RETRYABLE', reason: 'AMBIGUOUS' });
    await publishToChannel(deps, client, socialEdition(), 'official');
    expect(await store.read(ref)).toMatchObject({ status: 'POSTED', attempts: 2 });
  });

  it('un rechazo del proveedor queda bloqueado y no se reintenta', async () => {
    const { deps, client, store } = setup();
    client.next(() => {
      throw new SocialRequestError('REJECTED', { status: 400, beforeWrite: true });
    });
    await publishToChannel(deps, client, socialEdition(), 'official');
    await publishToChannel(deps, client, socialEdition(), 'official');
    expect(client.publishCalls).toBe(1);
    expect(await store.read(ref)).toMatchObject({
      status: 'BLOCKED',
      reason: 'REJECTED',
      httpStatus: 400,
    });
  });

  it('respeta el momento de reintento que informa el límite de tasa', async () => {
    let now = new Date('2027-01-02T12:00:00Z');
    const { deps, client, store } = setup(() => now);
    const retryAt = Date.parse('2027-01-02T13:00:00Z') / 1000;
    client.next(() => {
      throw new SocialRequestError('RATE_LIMIT', { status: 429, retryAt, beforeWrite: true });
    });
    await publishToChannel(deps, client, socialEdition(), 'official');
    await publishToChannel(deps, client, socialEdition(), 'official');
    expect(client.publishCalls).toBe(1);
    expect(await store.read(ref)).toMatchObject({ status: 'RETRYABLE', retryAt });
    now = new Date('2027-01-02T13:00:01Z');
    await publishToChannel(deps, client, socialEdition(), 'official');
    expect(await store.read(ref)).toMatchObject({ status: 'POSTED' });
    expect((await store.read(ref))?.retryAt).toBeUndefined();
  });

  it('bloquea localmente si no se puede componer y reintenta cuando se corrige', async () => {
    const { deps, client, store, composer } = setup();
    const original = composer.compose.bind(composer);
    composer.compose = () => Promise.resolve({ ok: false, reason: 'NOTE_TOO_LONG' });
    await publishToChannel(deps, client, socialEdition(), 'official');
    expect(await store.read(ref)).toMatchObject({
      status: 'BLOCKED',
      reason: 'COMPOSE_NOTE_TOO_LONG',
    });
    expect(client.publishCalls).toBe(0);
    composer.compose = original;
    await publishToChannel(deps, client, socialEdition(), 'official');
    expect(await store.read(ref)).toMatchObject({ status: 'POSTED' });
  });

  it('exige que el texto lleve el enlace permanente para poder reconciliar', async () => {
    const { deps, client, store, composer } = setup();
    composer.compose = () =>
      Promise.resolve({
        ok: true,
        post: { text: 'sin enlace', image: { url: 'https://x/y.png', alt: '' } },
      });
    await publishToChannel(deps, client, socialEdition(), 'official');
    expect(client.publishCalls).toBe(0);
    expect(await store.read(ref)).toMatchObject({
      status: 'BLOCKED',
      reason: 'COMPOSE_MISSING_PERMALINK',
    });
  });

  it('pasa al cliente un plazo dentro de la reserva', async () => {
    const { deps, client } = setup();
    let deadline = 0;
    client.publish = async (post: SocialPost, options: { deadline: number }) => {
      deadline = options.deadline;
      return client.land(post);
    };
    await publishToChannel(deps, client, socialEdition(), 'official');
    expect(deadline).toBe(Date.parse('2027-01-02T12:00:00Z') + RESERVATION_MS);
  });

  it('las pruebas de prelanzamiento usan su propio registro', async () => {
    const { deps, client, store } = setup();
    const edition = socialEdition({ key: 'pre_test-1', kind: 'prelaunch', folio: undefined });
    await publishToChannel(deps, client, edition, 'prelaunch');
    expect(
      await store.read({ scope: 'prelaunch', key: 'pre_test-1', channel: 'instagram' }),
    ).toMatchObject({
      status: 'POSTED',
    });
    expect(
      await store.read({ scope: 'official', key: 'pre_test-1', channel: 'instagram' }),
    ).toBeUndefined();
  });

  it('una excepción inesperada del cliente deja la reserva para reconciliar', async () => {
    const { deps, client, store } = setup();
    client.next(() => {
      throw new TypeError('boom');
    });
    await expect(publishToChannel(deps, client, socialEdition(), 'official')).rejects.toThrow(
      'boom',
    );
    expect(await store.read(ref)).toMatchObject({ status: 'POSTING' });
  });

  it('guarda el diagnóstico sanitizado del proveedor y lo limpia al reintentar con éxito', async () => {
    const { deps, client, store } = setup();
    const diagnostic = { code: 200, subcode: 1815, type: 'OAuthException', message: 'denied' };
    client.next(() => {
      throw new SocialRequestError('AUTH', { status: 403, beforeWrite: true, diagnostic });
    });
    const failed = await publishToChannel(deps, client, socialEdition(), 'official');
    expect(failed).toMatchObject({ status: 'RETRYABLE', reason: 'AUTH', httpStatus: 403 });
    expect(await store.read(ref)).toMatchObject({ httpStatus: 403, diagnostic });
    await publishToChannel(deps, client, socialEdition(), 'official');
    const record = await store.read(ref);
    expect(record).toMatchObject({ status: 'POSTED', attempts: 2 });
    expect(record).not.toHaveProperty('diagnostic');
    expect(client.publishCalls).toBe(2);
  });
});

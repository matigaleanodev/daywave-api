import { describe, expect, it, vi } from 'vitest';
import { lazyChannelClient, parseSocialChannels } from '../../src/social/channels.ts';
import { MissingParameterError } from '../../src/config/parameters.ts';
import { SocialRequestError } from '../../src/social/types.ts';
import { fakeClient } from '../support/social.ts';

describe('parseSocialChannels', () => {
  it('vacío o ausente deja todos los canales apagados', () => {
    expect(parseSocialChannels(undefined)).toEqual([]);
    expect(parseSocialChannels(' ')).toEqual([]);
  });

  it('acepta la lista separada por comas en orden fijo y sin repetidos', () => {
    expect(parseSocialChannels('facebook, threads,instagram,threads')).toEqual([
      'instagram',
      'threads',
      'facebook',
    ]);
  });

  it('rechaza un canal desconocido', () => {
    expect(() => parseSocialChannels('instagram,x')).toThrow('Unknown social channel');
  });
});

describe('lazyChannelClient', () => {
  it('carga el cliente una sola vez, en el primer uso', async () => {
    const real = fakeClient('threads');
    const load = vi.fn(async () => real);
    const client = lazyChannelClient('threads', load);

    expect(load).not.toHaveBeenCalled();
    await client.check();
    await client.findPublished('https://x.test', '2027-01-01T00:00:00Z');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('una credencial faltante es AUTH antes de escribir; otro fallo de carga es UNAVAILABLE', async () => {
    const missing = lazyChannelClient('instagram', async () => {
      throw new MissingParameterError('/tracks365/meta/page-access-token');
    });
    const broken = lazyChannelClient('facebook', async () => {
      throw new Error('ssm down');
    });
    const post = { text: 't', image: { url: 'https://i.test/a.jpg', alt: 'a' } };

    await expect(missing.publish(post, { deadline: 0 })).rejects.toMatchObject({
      reason: 'AUTH',
      beforeWrite: true,
    });
    const error = await broken.publish(post, { deadline: 0 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SocialRequestError);
    expect(error).toMatchObject({ reason: 'UNAVAILABLE', beforeWrite: true });
  });

  it('reintenta la carga en el próximo uso si falló', async () => {
    const load = vi
      .fn<() => Promise<ReturnType<typeof fakeClient>>>()
      .mockRejectedValueOnce(new Error('ssm down'))
      .mockResolvedValueOnce(fakeClient('threads'));
    const client = lazyChannelClient('threads', load);

    await expect(client.check()).rejects.toBeInstanceOf(SocialRequestError);
    await expect(client.check()).resolves.toMatchObject({ accountId: 'threads-account' });
  });
});

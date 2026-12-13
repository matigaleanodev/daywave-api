import { describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { createGraphClient, MetaRequestError } from '../../../src/social/meta/graph.ts';
import { graphError } from '../../../src/social/meta/simulated-graph.ts';

const respond = (status: number, body: unknown, headers?: Record<string, string>) =>
  vi.fn<typeof fetch>(async () => Response.json(body, { status, ...(headers && { headers }) }));

const graph = (fetcher: typeof fetch, extra: { appSecret?: string } = {}) =>
  createGraphClient({ accessToken: 'secret-token', fetch: fetcher, ...extra });

describe('Graph API client', () => {
  it('envía el token en el encabezado, nunca en la URL, y los POST como formulario', async () => {
    const fetcher = respond(200, { id: '1' });
    await graph(fetcher).post('123/photos', { caption: 'Hola #día' }, { publishing: true });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe('https://graph.facebook.com/v26.0/123/photos');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer secret-token');
    expect(String(init?.body)).toBe('caption=Hola+%23d%C3%ADa');
    expect(init?.redirect).toBe('error');
  });

  it('agrega appsecret_proof cuando hay secreto de la app', async () => {
    const fetcher = respond(200, { id: '1' });
    await graph(fetcher, { appSecret: 'app-secret' }).get('123', { fields: 'id' });
    const url = new URL(String(fetcher.mock.calls[0]![0]));
    expect(url.searchParams.get('appsecret_proof')).toBe(
      createHmac('sha256', 'app-secret').update('secret-token').digest('hex'),
    );
    expect(url.searchParams.has('access_token')).toBe(false);
  });

  it.each([
    [graphError(190, { subcode: 463 }), 'AUTH', true],
    [graphError(10), 'AUTH', true],
    [graphError(200), 'AUTH', true],
    [graphError(4), 'RATE_LIMIT', true],
    [graphError(17), 'RATE_LIMIT', true],
    [graphError(32), 'RATE_LIMIT', true],
    [graphError(613), 'RATE_LIMIT', true],
    [graphError(80001), 'RATE_LIMIT', true],
    [graphError(80002), 'RATE_LIMIT', true],
    [graphError(9, { subcode: 2207042 }), 'PUBLISH_LIMIT', true],
    [graphError(9007, { subcode: 2207027 }), 'TRANSIENT', true],
    [graphError(24, { subcode: 2207008 }), 'TRANSIENT', true],
    [graphError(9004, { subcode: 2207052 }), 'MEDIA', true],
    [graphError(36003, { subcode: 2207009 }), 'MEDIA', true],
    [graphError(324), 'MEDIA', true],
    [graphError(368), 'RESTRICTED', true],
    [graphError(25, { subcode: 2207050 }), 'RESTRICTED', true],
    [graphError(4, { subcode: 2207051 }), 'RESTRICTED', true],
    [graphError(506), 'DUPLICATE', false],
    [graphError(100), 'REJECTED', true],
    [graphError(36004, { subcode: 2207010 }), 'REJECTED', true],
    [graphError(100, { transient: true }), 'TRANSIENT', true],
    [graphError(2), 'AMBIGUOUS', false],
    [graphError(1, { subcode: 2207001 }), 'AMBIGUOUS', false],
  ])('clasifica %j en una escritura que publica', async ({ status, body }, reason, beforeWrite) => {
    const promise = graph(respond(status, body)).post('1/media_publish', {}, { publishing: true });
    await expect(promise).rejects.toMatchObject({ reason, beforeWrite });
  });

  it('un error de servidor en una escritura que no publica es transitorio y seguro', async () => {
    await expect(
      graph(respond(500, graphError(2).body)).post('1/media', {}, { publishing: false }),
    ).rejects.toMatchObject({ reason: 'TRANSIENT', beforeWrite: true });
  });

  it.each([
    [
      'corte de red',
      vi.fn<typeof fetch>(async () => Promise.reject(new TypeError('fetch failed'))),
    ],
    [
      'respuesta sin JSON',
      vi.fn<typeof fetch>(async () => new Response('<html>', { status: 200 })),
    ],
    ['HTTP 502', respond(502, {})],
  ])('%s al publicar es ambiguo', async (_name, fetcher) => {
    await expect(graph(fetcher).post('1/photos', {}, { publishing: true })).rejects.toMatchObject({
      reason: 'AMBIGUOUS',
      beforeWrite: false,
    });
  });

  it('el mismo corte de red en una lectura es transitorio', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Promise.reject(new TypeError('fetch failed')));
    await expect(graph(fetcher).get('1')).rejects.toMatchObject({
      reason: 'TRANSIENT',
      beforeWrite: true,
    });
  });

  it('informa la espera de BUC del encabezado y no incluye token ni texto en el mensaje', async () => {
    const usage = JSON.stringify({
      '999': [{ type: 'pages', call_count: 100, estimated_time_to_regain_access: 7 }],
    });
    const error = await graph(
      respond(400, graphError(80001).body, { 'x-business-use-case-usage': usage }),
    )
      .post('1/photos', { caption: 'texto privado' }, { publishing: true })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MetaRequestError);
    expect(error).toMatchObject({ reason: 'RATE_LIMIT', retryAfterMs: 7 * 60_000, code: 80001 });
    expect(String((error as Error).message)).not.toMatch(/secret-token|texto privado/);
  });

  it('no empieza una escritura si no entra en el plazo', async () => {
    const fetcher = respond(200, { id: '1' });
    const client = createGraphClient({ accessToken: 't', fetch: fetcher, now: () => 10_000 });
    await expect(
      client.post('1/photos', {}, { publishing: true, deadline: 10_500 }),
    ).rejects.toMatchObject({ reason: 'DEADLINE', beforeWrite: true });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('sigue paginación solo dentro del mismo recurso de Graph', async () => {
    const fetcher = respond(200, { data: [] });
    const client = graph(fetcher);
    await expect(
      client.getNext('https://evil.example/v26.0/1/media?after=x', '1/media'),
    ).rejects.toMatchObject({ reason: 'AMBIGUOUS' });
    await expect(
      client.getNext('https://graph.facebook.com/v26.0/2/media?after=x', '1/media'),
    ).rejects.toMatchObject({ reason: 'AMBIGUOUS' });
    await client.getNext(
      'https://graph.facebook.com/v26.0/1/media?after=x&access_token=leaked',
      '1/media',
    );
    const url = new URL(String(fetcher.mock.calls[0]![0]));
    expect(url.searchParams.get('after')).toBe('x');
    expect(url.searchParams.has('access_token')).toBe(false);
  });
});

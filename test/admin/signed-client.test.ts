import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createSignedAdminClient } from '../../src/admin/signed-client.ts';

const setup = {
  origin: 'https://sample.execute-api.us-east-1.amazonaws.com/',
  region: 'us-east-1',
  credentials: async () => ({
    accessKeyId: 'AKIDTEST',
    secretAccessKey: 'fake-secret-not-a-credential',
    sessionToken: 'synthetic-session',
  }),
  now: () => new Date('2026-12-13T12:00:00Z'),
};

describe('cliente SigV4 editorial', () => {
  it('firma el mismo cuerpo y query enviados, con token de sesión y sin redirecciones', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: { ok: true } }));
    const body = { dryRun: true, requestId: 'ensayo-01', reason: 'Prueba sintética' };
    const client = createSignedAdminClient({ ...setup, fetcher });
    expect(
      await client({ method: 'PUT', path: '/days/2027-01-01', query: { a: 'a b' }, body }),
    ).toEqual({ data: { ok: true } });
    const [url, request] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe(
      'https://sample.execute-api.us-east-1.amazonaws.com/api/admin/days/2027-01-01?a=a%20b',
    );
    expect(request).toMatchObject({
      method: 'PUT',
      redirect: 'error',
      body: JSON.stringify(body),
      headers: {
        authorization: expect.stringMatching(
          /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/20261213\/us-east-1\/execute-api\/aws4_request, SignedHeaders=/,
        ),
        'x-amz-security-token': 'synthetic-session',
        'x-amz-content-sha256': createHash('sha256').update(JSON.stringify(body)).digest('hex'),
      },
    });
  });

  it('solo acepta HTTPS de API Gateway en la región configurada y rechaza rutas relativas al host', async () => {
    for (const origin of [
      'https://example.org',
      'http://sample.execute-api.us-east-1.amazonaws.com',
      'https://sample.execute-api.us-west-2.amazonaws.com',
    ]) {
      expect(() => createSignedAdminClient({ ...setup, origin })).toThrow('ADMIN_API_URL');
    }
    const fetcher = vi.fn<typeof fetch>();
    const client = createSignedAdminClient({ ...setup, fetcher });
    await expect(client({ method: 'GET', path: '/../../public' })).rejects.toThrow();
    await expect(client({ method: 'GET', path: '/%2e%2e/%2e%2e/public' })).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

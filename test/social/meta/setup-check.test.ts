import { describe, expect, it, vi } from 'vitest';
import { inspectMetaToken, REQUIRED_META_SCOPES } from '../../../src/social/meta/setup-check.ts';

const debugResponse = (data: Record<string, unknown>) =>
  vi.fn<typeof fetch>(async () => Response.json({ data }));

const base = {
  app_id: '42',
  type: 'PAGE',
  is_valid: true,
  expires_at: 0,
  data_access_expires_at: 1_900_000_000,
  scopes: [...REQUIRED_META_SCOPES],
  granular_scopes: [
    { scope: 'pages_manage_posts', target_ids: ['100'] },
    { scope: 'instagram_content_publish', target_ids: ['178'] },
  ],
};

describe('inspectMetaToken', () => {
  it('usa el token de app, no expone el token y resume permisos y vencimientos', async () => {
    const fetcher = debugResponse(base);
    const report = await inspectMetaToken({
      appId: '42',
      appSecret: 'shh',
      inputToken: 'page-token',
      pageId: '100',
      instagramUserId: '178',
      fetch: fetcher,
    });
    expect(report).toEqual({
      valid: true,
      appMatches: true,
      type: 'PAGE',
      expiresAt: null,
      dataAccessExpiresAt: '2030-03-17T17:46:40.000Z',
      missingScopes: [],
      pageGranted: true,
      instagramGranted: true,
      ok: true,
    });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(new URL(String(url)).pathname).toBe('/v26.0/debug_token');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer 42|shh');
    expect(JSON.stringify(report)).not.toContain('page-token');
  });

  it('marca permisos faltantes, otra app y cuentas no concedidas', async () => {
    const report = await inspectMetaToken({
      appId: '42',
      appSecret: 'shh',
      inputToken: 't',
      pageId: '100',
      instagramUserId: '178',
      fetch: debugResponse({
        ...base,
        app_id: '7',
        expires_at: 1_900_000_000,
        scopes: ['pages_show_list'],
        granular_scopes: [{ scope: 'pages_manage_posts', target_ids: ['999'] }],
      }),
    });
    expect(report).toMatchObject({
      appMatches: false,
      expiresAt: '2030-03-17T17:46:40.000Z',
      pageGranted: false,
      instagramGranted: false,
      ok: false,
    });
    expect(report.missingScopes).toContain('pages_manage_posts');
  });
});

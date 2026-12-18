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
    expect(report).toMatchObject({
      valid: true,
      appMatches: true,
      type: 'PAGE',
      expiresAt: null,
      dataAccessExpiresAt: '2030-03-17T17:46:40.000Z',
      missingScopes: [],
      pageGranted: true,
      instagramGranted: true,
      pageMatches: null,
      tasks: null,
      problems: [],
      ok: true,
    });
    expect(report.checks.unverifiable.length).toBeGreaterThan(0);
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

  describe('Facebook exige un token de Página', () => {
    const facebook = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      inspectMetaToken({
        appId: '42',
        appSecret: 'shh',
        inputToken: 'secret-token',
        pageId: '100',
        instagramUserId: '178',
        requiredType: 'PAGE',
        now: () => 1_800_000_000_000,
        fetch: vi.fn<typeof fetch>(async (url) =>
          Response.json(
            new URL(String(url)).pathname.endsWith('/debug_token')
              ? { data: { ...base, ...data } }
              : { id: '100', ...extra },
          ),
        ),
      });

    it('rechaza un token USER aunque tenga todos los permisos y explica el motivo', async () => {
      const report = await facebook({ type: 'USER' });
      expect(report).toMatchObject({ ok: false, type: 'USER', problems: ['TOKEN_TYPE_NOT_PAGE'] });
      expect(report.explanation).toContain('PAGE access token');
      expect(JSON.stringify(report)).not.toContain('secret-token');
    });

    it('acepta un token de Página de la Página configurada con la tarea de publicar', async () => {
      const report = await facebook({ profile_id: '100' }, { tasks: ['CREATE_CONTENT'] });
      expect(report).toMatchObject({ ok: true, pageMatches: true, tasks: ['CREATE_CONTENT'] });
      expect(report.checks.verified).toEqual(expect.arrayContaining(['token Page', 'Page tasks']));
    });

    it('rechaza un token de otra Página, vencido o sin la tarea de publicar', async () => {
      expect((await facebook({ profile_id: '999' })).problems).toContain('TOKEN_PAGE_MISMATCH');
      expect((await facebook({ expires_at: 1_700_000_000 })).problems).toContain('TOKEN_EXPIRED');
      const noTask = await facebook({ profile_id: '100' }, { tasks: ['ANALYZE'] });
      expect(noTask.problems).toEqual(['PAGE_TASK_MISSING']);
    });

    it('declara no verificable lo que Meta no informa', async () => {
      const report = await facebook({});
      expect(report.ok).toBe(true);
      expect(report.checks.unverifiable).toEqual(
        expect.arrayContaining([
          'token Page (profile_id not reported)',
          'Page tasks (not reported)',
        ]),
      );
    });
  });
});

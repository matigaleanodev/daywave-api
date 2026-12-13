import { describe, expect, it } from 'vitest';
import { createBoundedResolver } from '../../src/catalog/bounded-resolver.ts';

describe('resolutor acotado de la API', () => {
  it('solo consulta los proveedores canónicos y se identifica', async () => {
    const hosts = new Set<string>();
    const agents = new Set<string>();
    let clock = 0;
    const resolve = createBoundedResolver('https://example.org/daywave', {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      fetch: async (url, init) => {
        hosts.add(new URL(String(url)).host);
        agents.add(new Headers(init?.headers).get('user-agent') ?? '');
        clock += 100;
        return new Response('{"artists":[],"recordings":[],"works":[]}', {
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const { failures } = await resolve({ title: 'Faro Azul', artist: 'Los Inventados' });
    expect(failures).toEqual([]);
    expect(
      [...hosts].every((h) =>
        ['musicbrainz.org', 'api.listenbrainz.org', 'query.wikidata.org'].includes(h),
      ),
    ).toBe(true);
    expect([...agents]).toEqual(['daywave-api ( https://example.org/daywave )']);
  });

  it('vencido el presupuesto, falla sin esperar ni seguir pidiendo', async () => {
    let clock = 0;
    let requests = 0;
    const resolve = createBoundedResolver('contacto', {
      budgetMs: 1_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      fetch: async () => {
        requests += 1;
        clock += 5_000;
        throw new TypeError('fetch failed');
      },
    });
    const { failures } = await resolve({ title: 'Faro Azul', artist: 'Los Inventados' });
    expect(failures.map((f) => f.source)).toContain('musicbrainz');
    expect(requests).toBe(1);
    expect(clock).toBeLessThan(10_000);
  });
});

describe('búsqueda de grabaciones acotada', () => {
  it('con maxPages corta la paginación y marca el resultado como truncado', async () => {
    const { createMusicBrainz } = await import('../../src/catalog/sources/musicbrainz.ts');
    const urls: string[] = [];
    const http = {
      get: async (url: string) => {
        urls.push(url);
        const offset = Number(new URL(url).searchParams.get('offset'));
        return {
          status: 'ok' as const,
          url,
          retrievedAt: '2026-12-13T00:00:00.000Z',
          data: {
            count: 1000,
            recordings: Array.from({ length: 100 }, (_, i) => ({
              id: `r${offset + i}`,
              title: 'T',
            })),
          },
        };
      },
      post: async () => {
        throw new Error('no');
      },
      stats: () => [],
    };
    const result = await createMusicBrainz(http as never, { maxPages: 3 }).recordings('T', 'a');
    // Tres páginas de la búsqueda general y tres de la de lo oficial.
    expect(urls.filter((u) => u.includes('/recording?'))).toHaveLength(6);
    expect(result).toMatchObject({ status: 'ok', truncated: true });
  });
});

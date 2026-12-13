import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSourceHttp, type SourceHttpOptions } from '../../src/catalog/sources/http.ts';
import { createListenBrainz } from '../../src/catalog/sources/listenbrainz.ts';
import { createMusicBrainz } from '../../src/catalog/sources/musicbrainz.ts';
import { createWikidata } from '../../src/catalog/sources/wikidata.ts';
import { ARTIST_A, REC_1, WORK_1 } from '../support/catalog-fakes.ts';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

interface Reply {
  status?: number;
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

function http(replies: Reply[], options: Partial<SourceHttpOptions> = {}) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const waits: number[] = [];
  let time = 0;
  const client = createSourceHttp({
    userAgent: 'pruebas/1 ( ejemplo@example.test )',
    now: () => time,
    sleep: async (ms) => {
      waits.push(ms);
      time += ms;
    },
    fetch: async (input, init) => {
      calls.push({ url: String(input), headers: init?.headers as Record<string, string> });
      const reply = replies.length > 1 ? replies.shift()! : replies[0]!;
      return new Response(reply.text ?? JSON.stringify(reply.body ?? {}), {
        status: reply.status ?? 200,
        ...(reply.headers && { headers: reply.headers }),
      });
    },
    ...options,
  });
  return { client, calls, waits };
}

const MB_URL = 'https://musicbrainz.org/ws/2/x';

describe('cliente de fuentes', () => {
  it('se identifica y deja al menos un segundo entre pedidos a MusicBrainz', async () => {
    const { client, calls, waits } = http([{ body: { a: 1 } }]);
    await client.get(MB_URL);
    await client.get(`${MB_URL}?2`);
    expect(calls[0]!.headers['user-agent']).toContain('ejemplo@example.test');
    expect(waits).toContain(1100);
  });

  it('reintenta un 503 y los cuenta', async () => {
    const { client } = http([{ status: 503 }, { body: { a: 1 } }]);
    expect(await client.get(MB_URL)).toMatchObject({ status: 'ok', data: { a: 1 } });
    expect(client.stats()).toEqual([
      expect.objectContaining({ requests: 2, retries: 1, failures: 0 }),
    ]);
  });

  it('los reintentos son acotados', async () => {
    const { client, calls } = http([{ status: 503 }]);
    expect(await client.get(MB_URL)).toMatchObject({ status: 'error' });
    expect(calls).toHaveLength(6);
  });

  it('404 es ausencia, no error', async () => {
    const { client } = http([{ status: 404 }]);
    expect((await client.get(MB_URL)).status).toBe('missing');
  });

  it.each([{ status: 403 }, { text: '<html>checking your browser</html>' }])(
    'ante un bloqueo no insiste ni intenta esquivarlo (%o)',
    async (reply) => {
      const { client, calls } = http([reply]);
      expect((await client.get(MB_URL)).status).toBe('error');
      expect((await client.get(`${MB_URL}?2`)).status).toBe('error');
      expect(calls).toHaveLength(1);
    },
  );

  it('la caché evita repetir pedidos y conserva la fecha de consulta', async () => {
    const cacheDir = await mkdtemp(path.join(tmpdir(), 'catalog-cache-'));
    directories.push(cacheDir);
    const first = http([{ body: { a: 1 } }], { cacheDir });
    const before = await first.client.get(MB_URL);
    const second = http([{ body: { a: 2 } }], { cacheDir });
    expect(await second.client.get(MB_URL)).toEqual(before);
    expect(second.calls).toHaveLength(0);
  });

  it('el token de ListenBrainz solo viaja a ListenBrainz', async () => {
    const { client, calls } = http([{ body: [] }], { listenBrainzToken: 'secreto' });
    await createListenBrainz(client).topRecordings(ARTIST_A);
    await client.get(MB_URL);
    expect(calls[0]!.headers.authorization).toBe('Token secreto');
    expect(calls[1]!.headers.authorization).toBeUndefined();
  });

  it('MusicBrainz: traduce grabaciones y lanzamientos', async () => {
    const { client } = http([
      {
        body: {
          count: 1,
          recordings: [
            {
              id: REC_1,
              title: 'Faro Azul',
              length: 200000,
              releases: [
                {
                  status: 'Official',
                  date: '1991',
                  'artist-credit': [{ artist: { id: 'otro' } }],
                  'release-group': { id: 'rg', title: 'Varios', 'primary-type': 'Album' },
                },
              ],
            },
          ],
        },
      },
    ]);
    expect(await createMusicBrainz(client).recordings('Faro Azul', ARTIST_A)).toMatchObject({
      status: 'ok',
      data: [{ mbid: REC_1, releases: [{ title: 'Varios', ownArtist: false, date: '1991' }] }],
    });
  });

  it('MusicBrainz: respuesta parcial de una grabación', async () => {
    const { client } = http([{ body: { id: REC_1, title: 'Faro Azul' } }]);
    expect(await createMusicBrainz(client).recording(REC_1)).toMatchObject({
      status: 'ok',
      data: { isrcs: [], genres: [], credit: '' },
    });
  });

  it('ListenBrainz: sin dato no es cero', async () => {
    const { client } = http([
      { body: [{ recording_mbid: REC_1, total_listen_count: null, total_user_count: null }] },
    ]);
    expect((await createListenBrainz(client).popularity([REC_1])).status).toBe('missing');
  });

  it('Wikidata: toma la fecha más antigua del ítem original', async () => {
    const row = (item: string, date: string) => ({
      item: { value: `http://www.wikidata.org/entity/${item}` },
      date: { value: `${date}T00:00:00Z` },
      genreLabel: { value: 'rock' },
    });
    const { client } = http([
      {
        body: {
          results: {
            bindings: [
              row('Q10', '1992-01-01'),
              row('Q900', '2001-01-01'),
              row('Q10', '1991-02-03'),
            ],
          },
        },
      },
    ]);
    expect(await createWikidata(client).song({ work: WORK_1 })).toMatchObject({
      status: 'ok',
      data: { item: 'Q10', date: '1991-02-03', genres: ['rock'], otherItems: ['Q900'] },
    });
  });

  it('Wikidata: no arma consultas con identificadores inválidos', async () => {
    const { client, calls } = http([{ body: {} }]);
    expect((await createWikidata(client).song({ work: '" } DROP' })).status).toBe('missing');
    expect(calls).toHaveLength(0);
  });
});

describe('búsqueda paginada inestable', () => {
  it('suma la consulta de lanzamientos oficiales para no perder grabaciones', async () => {
    const page = (id: string, count: number) => ({
      body: { count, recordings: [{ id, title: 'Faro Azul' }] },
    });
    const { client, calls } = http([page('a', 150), page('a', 150), page(REC_1, 1)]);
    const result = await createMusicBrainz(client).recordings('Faro Azul', ARTIST_A);
    expect(result.status === 'ok' && result.data.map((r) => r.mbid).sort()).toEqual(['a', REC_1]);
    expect(decodeURIComponent(calls.at(-1)!.url).replaceAll('+', ' ')).toContain(
      'status:official AND NOT secondarytype:live',
    );
    expect(result).toMatchObject({ truncated: true });
  });
});

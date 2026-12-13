import { describe, expect, it } from 'vitest';
import type { LinkQuery } from '../../src/links/link-provider.ts';
import { createSpotifyLinkProvider } from '../../src/links/spotify-link-provider.ts';

// Respuestas sintéticas: nunca contenido real de Spotify.
const id = (n: number) => `${'x'.repeat(21)}${n}`;
const track = (n: number, extra: Record<string, unknown> = {}) => ({
  id: id(n),
  name: 'Faro Azul',
  duration_ms: 200_000,
  is_playable: true,
  external_ids: { isrc: 'XX0000000001' },
  artists: [{ name: 'Los Inventados' }],
  album: { name: 'Primer Disco', album_type: 'album', release_date: '1991-05-01' },
  ...extra,
});
const QUERY: LinkQuery = {
  title: 'Faro Azul',
  artist: 'Los Inventados',
  album: 'Primer Disco',
  isrcs: ['XX0000000001'],
  durationMs: 201_000,
};

function provider(answer: (q: string) => unknown[], status = 200) {
  const queries: string[] = [];
  const links = createSpotifyLinkProvider({
    tokens: { getAccessToken: async () => 'token' },
    policy: { timeoutMs: 1000, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0, maxRetryAfterMs: 0 },
    http: {
      fetch: async (input) => {
        const q = new URL(String(input)).searchParams.get('q')!;
        queries.push(q);
        return new Response(JSON.stringify({ tracks: { items: answer(q) } }), { status });
      },
    },
    now: () => new Date('2027-01-01T00:00:00Z'),
  });
  return { links, queries };
}

describe('enlaces de Spotify', () => {
  it('usa ISRC primero y devuelve solo ID, URL y veredicto', async () => {
    const { links, queries } = provider(() => [track(1)]);
    expect(await links.resolve(QUERY)).toEqual({
      verdict: 'verified',
      trackId: id(1),
      url: `https://open.spotify.com/track/${id(1)}`,
      method: 'isrc',
      reasons: [],
      checkedAt: '2027-01-01T00:00:00.000Z',
    });
    expect(queries).toEqual(['isrc:XX0000000001']);
    expect(links.isrcSupport()).toEqual({ seen: 1, withIsrc: 1 });
  });

  it('prefiere el álbum original a un recopilatorio y acepta remasters', async () => {
    const { links } = provider(() => [
      track(1, { album: { name: 'Éxitos', album_type: 'compilation', release_date: '1980' } }),
      track(2, { name: 'Faro Azul - Remastered 2011' }),
    ]);
    expect((await links.resolve(QUERY)).trackId).toBe(id(2));
  });

  it.each([
    ['en vivo', { name: 'Faro Azul - Live' }, 'other-version'],
    ['álbum en vivo', { album: { name: 'Live in Town' } }, 'other-version'],
    ['regrabación', { name: "Faro Azul (Taylor's Version)" }, 'other-version'],
    ['otra duración', { duration_ms: 260_000 }, 'duration-mismatch'],
    ['no reproducible', { is_playable: false }, 'not-playable'],
  ])('no sustituye en silencio: %s', async (_label, extra, reason) => {
    const { links } = provider(() => [track(1, extra)]);
    const result = await links.resolve(QUERY);
    expect(result.verdict).toBe('review');
    expect(result.reasons).toContain(reason);
  });

  it('un cover no se ofrece como coincidencia', async () => {
    const { links } = provider(() => [track(1, { artists: [{ name: 'Otra Banda' }] })]);
    expect(await links.resolve(QUERY)).toMatchObject({
      verdict: 'not-found',
      reasons: ['no-results'],
    });
  });

  it('un error del proveedor no se confunde con ausencia', async () => {
    const { links } = provider(() => [], 500);
    expect(await links.resolve(QUERY)).toMatchObject({
      verdict: 'error',
      reasons: ['provider-error'],
    });
  });
});

describe('otras escrituras', () => {
  it('acepta el artista pedido y el título en otro idioma, y remasters en español', async () => {
    const { links } = provider(() => [track(1, { name: 'Faro Azul - Remasterizado 2008' })]);
    const result = await links.resolve({
      ...QUERY,
      title: 'Blue Lighthouse',
      artist: '架空の人',
      altTitles: ['Faro Azul'],
      altArtists: ['Los Inventados'],
    });
    expect(result.verdict).toBe('verified');
  });
});

describe('artistas con un nombre que empieza igual', () => {
  it('no acepta "Queen" por "Queen Latifah"', async () => {
    const { links } = provider(() => [track(1, { artists: [{ name: 'Queen' }] })]);
    const result = await links.resolve({ ...QUERY, artist: 'Queen Latifah' });
    expect(result.verdict).not.toBe('verified');
  });
});

describe('límite de cuota', () => {
  it('tras un 429 no vuelve a llamar a Spotify', async () => {
    const { links, queries } = provider(() => [], 429);
    await links.resolve(QUERY);
    const calls = queries.length;
    expect(await links.resolve(QUERY)).toMatchObject({ verdict: 'error' });
    expect(queries).toHaveLength(calls);
  });
});

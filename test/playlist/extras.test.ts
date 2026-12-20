import { describe, expect, it, vi, type Mock } from 'vitest';
import {
  createExtraPlaylistSource,
  type ExtraPlaylistSource,
  type PlaylistExtra,
} from '../../src/playlist/extras.ts';
import { InMemoryPlaylistState } from '../../src/playlist/state.ts';
import {
  LOCK_TTL_MS,
  syncPlaylists,
  WriteBudgetExhaustedError,
  type SyncDependencies,
} from '../../src/playlist/sync.ts';
import {
  AmbiguousSpotifyWriteError,
  createSpotifyPlaylistClient,
} from '../../src/spotify/playlist-client.ts';
import { DEFAULT_HTTP_POLICY } from '../../src/shared/resilient-fetch.ts';
import { InMemoryTrackRepository } from '../../src/tracks/in-memory-repository.ts';
import type { DailyTrack } from '../../src/tracks/types.ts';
import {
  at,
  days,
  edition,
  extra,
  extraTrackId as extraTrack,
  fakePlaylists,
  fakeResolver,
  SPOTIFY_TRACE,
  trackId as spotifyId,
} from './support.ts';

const PL = 'id-Daywave 2027';

interface FakeSource extends ExtraPlaylistSource {
  items: PlaylistExtra[];
  listForPlaylist: Mock<ExtraPlaylistSource['listForPlaylist']>;
}

function source(extras: PlaylistExtra[]): FakeSource {
  const holder: FakeSource = {
    items: extras,
    listForPlaylist: vi.fn<ExtraPlaylistSource['listForPlaylist']>(() =>
      Promise.resolve([...holder.items]),
    ),
  };
  return holder;
}

function setup(
  tracks: DailyTrack[],
  extras: PlaylistExtra[],
  now: string,
  playlists = fakePlaylists(),
) {
  const state = new InMemoryPlaylistState();
  const extrasSource = source(extras);
  const resolver = fakeResolver();
  const deps: SyncDependencies = {
    tracks: new InMemoryTrackRepository(tracks),
    extras: extrasSource,
    state,
    playlists: playlists.client,
    resolveEdition: resolver.resolveEdition,
    now: () => at(now),
  };
  return { deps, state, extrasSource, resolver, ...playlists };
}

describe('syncPlaylists con ediciones extraordinarias', () => {
  it('agrega la extraordinaria después de la ordinaria de su fecha y antes de la del día siguiente', async () => {
    const ctx = setup(
      days(1, 3),
      [extra('2027-01-02', 'ext_a', '2027-01-02T18:00:00.000Z', 1)],
      '2027-01-04T12:30:00Z',
    );

    const report = await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([spotifyId(1), spotifyId(2), extraTrack(1), spotifyId(3)]);
    expect(report.years[0]?.added).toEqual([
      '2027-01-01',
      '2027-01-02',
      '2027-01-02#ext_a',
      '2027-01-03',
    ]);
  });

  it('respeta el corte D+1 12:00 UTC aunque el instante de publicación ya haya pasado', async () => {
    const ctx = setup(
      days(1, 2),
      [extra('2027-01-02', 'ext_a', '2027-01-02T03:00:00.000Z', 1)],
      '2027-01-03T11:59:59Z', // última elegible: 2027-01-01
    );

    await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([spotifyId(1)]);
  });

  it('nunca agrega una extraordinaria cuyo instante de publicación todavía no llegó', async () => {
    const ctx = setup(
      days(1, 3),
      // Fecha elegible, pero publishAt posterior al reloj: todavía no es pública.
      [extra('2027-01-02', 'ext_a', '2027-01-05T00:00:00.000Z', 1)],
      '2027-01-04T12:30:00Z',
    );

    const report = await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).not.toContain(extraTrack(1));
    expect(report.years[0]?.added).not.toContain('2027-01-02#ext_a');
    expect(report.skippedUnlinked).not.toContain('2027-01-02#ext_a');
    expect(ctx.resolver.calls).not.toContain('2027-01-02#ext_a');
  });

  it('nunca agrega una extraordinaria de fecha futura ni anterior al lanzamiento', async () => {
    const ctx = setup(
      days(1, 3),
      [
        extra('2027-01-04', 'ext_futura', '2027-01-04T00:00:00.000Z', 1),
        extra('2026-12-31', 'ext_previa', '2026-12-31T12:00:00.000Z', 2),
      ],
      '2027-01-04T12:30:00Z',
    );

    await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([spotifyId(1), spotifyId(2), spotifyId(3)]);
  });

  it('ordena varias extraordinarias de la misma fecha por su instante de publicación', async () => {
    const ctx = setup(
      days(1, 2),
      [
        extra('2027-01-01', 'ext_tarde', '2027-01-01T22:00:00.000Z', 3),
        extra('2027-01-01', 'ext_b', '2027-01-01T09:00:00.000Z', 2),
        extra('2027-01-01', 'ext_a', '2027-01-01T09:00:00.000Z', 1),
      ],
      '2027-01-03T12:00:00Z',
    );

    await syncPlaylists(ctx.deps);

    // Mismo instante: desempata el identificador, así el orden es estable entre ejecuciones.
    expect(ctx.lists.get(PL)).toEqual([
      spotifyId(1),
      extraTrack(1),
      extraTrack(2),
      extraTrack(3),
      spotifyId(2),
    ]);
  });

  it('compara instantes absolutos aunque vengan con distinto desplazamiento', async () => {
    const ctx = setup(
      days(1, 1),
      [
        extra('2027-01-01', 'ext_z', '2027-01-01T10:00:00-03:00', 1), // 13:00 UTC
        extra('2027-01-01', 'ext_y', '2027-01-01T12:00:00Z', 2),
      ],
      '2027-01-02T12:00:00Z',
    );

    await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([spotifyId(1), extraTrack(2), extraTrack(1)]);
  });

  it('es idempotente: repetir la ejecución no duplica ni escribe', async () => {
    const ctx = setup(
      days(1, 3),
      [
        extra('2027-01-02', 'ext_a', '2027-01-02T18:00:00.000Z', 1),
        extra('2027-01-02', 'ext_b', '2027-01-02T19:00:00.000Z', 2),
      ],
      '2027-01-04T12:30:00Z',
    );
    await syncPlaylists(ctx.deps);
    ctx.spies.addTracks.mockClear();

    const second = await syncPlaylists(ctx.deps);
    const third = await syncPlaylists(ctx.deps);

    expect(second.years).toEqual([]);
    expect(third.years).toEqual([]);
    expect(ctx.spies.addTracks).not.toHaveBeenCalled();
    expect(ctx.lists.get(PL)).toHaveLength(5);
  });

  it('registra la extraordinaria con clave fecha#id sin tocar el registro de la ordinaria', async () => {
    const ctx = setup(
      days(1, 2),
      [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1)],
      '2027-01-03T12:00:00Z',
    );

    await syncPlaylists(ctx.deps);

    const synced = await ctx.state.listSynced(2027);
    expect(synced.find((entry) => entry.date === '2027-01-01' && !entry.extraId)).toEqual({
      date: '2027-01-01',
      syncedAt: '2027-01-03T12:00:00.000Z',
      origin: 'added',
    });
    expect(synced.find((entry) => entry.extraId === 'ext_a')).toEqual({
      date: '2027-01-01',
      extraId: 'ext_a',
      syncedAt: '2027-01-03T12:00:00.000Z',
      origin: 'added',
    });
    expect(synced).toHaveLength(3);
    expect(JSON.stringify(synced)).not.toMatch(SPOTIFY_TRACE);
  });

  it('agregar extraordinarias no cambia la playlist ni el estado de las ordinarias', async () => {
    const without = setup(days(1, 3), [], '2027-01-04T12:30:00Z');
    await syncPlaylists(without.deps);
    const withExtras = setup(
      days(1, 3),
      [extra('2027-01-02', 'ext_a', '2027-01-02T18:00:00.000Z', 1)],
      '2027-01-04T12:30:00Z',
    );
    await syncPlaylists(withExtras.deps);

    const ordinaryOf = async (state: InMemoryPlaylistState) =>
      (await state.listSynced(2027))
        .filter((entry) => !entry.extraId)
        .map(({ date, origin }) => ({ date, origin }));
    expect(await ordinaryOf(withExtras.state)).toEqual(await ordinaryOf(without.state));
    expect(withExtras.lists.get(PL)?.filter((id) => id !== extraTrack(1))).toEqual(
      without.lists.get(PL),
    );
  });

  it('incorpora tarde una extraordinaria de una fecha pasada en su lugar cronológico', async () => {
    const ctx = setup(days(1, 5), [], '2027-01-06T12:00:00Z');
    await syncPlaylists(ctx.deps);
    // Mati la pide después: fecha pasada, ya pública.
    ctx.extrasSource.items = [extra('2027-01-02', 'ext_a', '2027-01-02T20:00:00.000Z', 1)];

    const report = await syncPlaylists(ctx.deps);

    expect(report.years[0]?.added).toEqual(['2027-01-02#ext_a']);
    expect(ctx.lists.get(PL)).toEqual([
      spotifyId(1),
      spotifyId(2),
      extraTrack(1),
      spotifyId(3),
      spotifyId(4),
      spotifyId(5),
    ]);
  });

  it('una extraordinaria incorporada al día siguiente queda antes de una nueva del mismo día', async () => {
    const ctx = setup(
      days(1, 2),
      [extra('2027-01-01', 'ext_tarde', '2027-01-01T22:00:00.000Z', 2)],
      '2027-01-03T12:00:00Z',
    );
    await syncPlaylists(ctx.deps);
    ctx.extrasSource.items = [
      ...ctx.extrasSource.items,
      extra('2027-01-01', 'ext_temprana', '2027-01-01T08:00:00.000Z', 1),
    ];

    await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([spotifyId(1), extraTrack(1), extraTrack(2), spotifyId(2)]);
  });

  it('conserva y no reordena las incorporaciones manuales', async () => {
    const manual = spotifyId(500);
    const playlists = fakePlaylists({ [PL]: [manual, spotifyId(1), null, spotifyId(2)] });
    const ctx = setup(
      days(1, 2),
      [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1)],
      '2027-01-03T12:00:00Z',
      playlists,
    );

    const report = await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([manual, spotifyId(1), extraTrack(1), null, spotifyId(2)]);
    expect(report.years[0]?.playlistItems).toBe(4);
  });

  it('adopta una extraordinaria agregada a mano sin duplicarla', async () => {
    const playlists = fakePlaylists({ [PL]: [spotifyId(1), extraTrack(1)] });
    const ctx = setup(
      days(1, 1),
      [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1)],
      '2027-01-02T12:00:00Z',
      playlists,
    );

    const report = await syncPlaylists(ctx.deps);

    expect(report.years[0]?.adopted).toEqual(['2027-01-01', '2027-01-01#ext_a']);
    expect(ctx.spies.addTracks).not.toHaveBeenCalled();
    expect(
      (await ctx.state.listSynced(2027)).find((entry) => entry.extraId === 'ext_a'),
    ).toMatchObject({ origin: 'adopted' });
  });

  it('no agrega dos veces una canción que ya aparece como ordinaria', async () => {
    const ctx = setup(
      days(1, 2),
      [extra('2027-01-02', 'ext_a', '2027-01-02T18:00:00.000Z', 0, { recordingId: 'r1' })],
      '2027-01-03T12:00:00Z',
    );

    const report = await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([spotifyId(1), spotifyId(2)]);
    expect(report.years[0]?.shared).toEqual(['2027-01-02#ext_a']);
  });

  it('informa una extraordinaria publicada sin grabación propia y no la resuelve', async () => {
    const ctx = setup(
      days(1, 1),
      [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1, { recordingId: undefined })],
      '2027-01-02T12:00:00Z',
    );

    const report = await syncPlaylists(ctx.deps);

    expect(report.skippedUnlinked).toEqual(['2027-01-01#ext_a']);
    expect(ctx.resolver.calls).toEqual(['2027-01-01']);
    expect(ctx.lists.get(PL)).toEqual([spotifyId(1)]);
  });

  it('se recupera de un fallo parcial sin duplicar ni registrar lo que no se escribió', async () => {
    const playlists = fakePlaylists({ [PL]: [spotifyId(1), spotifyId(3)] });
    // Primer bloque (ext_a + ordinaria del 2) va bien; el segundo (ext_c al final) falla.
    playlists.failOn(2, new Error('network down'));
    const ctx = setup(
      days(1, 3),
      [
        extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1),
        extra('2027-01-03', 'ext_c', '2027-01-03T18:00:00.000Z', 3),
      ],
      '2027-01-04T12:30:00Z',
      playlists,
    );

    await expect(syncPlaylists(ctx.deps)).rejects.toThrow('network down');
    // Lo confirmado queda registrado (adoptadas y primer bloque); el bloque fallido, no.
    expect((await ctx.state.listSynced(2027)).map((e) => [e.date, e.extraId, e.origin])).toEqual([
      ['2027-01-01', undefined, 'adopted'],
      ['2027-01-03', undefined, 'adopted'],
      ['2027-01-01', 'ext_a', 'added'],
      ['2027-01-02', undefined, 'added'],
    ]);

    const report = await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([
      spotifyId(1),
      extraTrack(1),
      spotifyId(2),
      spotifyId(3),
      extraTrack(3),
    ]);
    expect(report.years[0]?.added).toEqual(['2027-01-03#ext_c']);
    expect(report.years[0]?.adopted).toEqual([]);
  });

  it('sin margen corta antes de resolver y escribir la extraordinaria y no registra nada', async () => {
    const ctx = setup(
      days(1, 1),
      [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1)],
      '2027-01-02T12:00:00Z',
      fakePlaylists({ [PL]: [spotifyId(1)] }),
    );

    const report = await syncPlaylists(ctx.deps, {
      deadlineMs: Date.parse('2027-01-02T12:00:10Z'),
    });

    expect(report.years[0]?.deferred).toEqual(['2027-01-01', '2027-01-01#ext_a']);
    expect(ctx.resolver.resolveEdition).not.toHaveBeenCalled();
    expect(ctx.spies.addTracks).not.toHaveBeenCalled();
    expect(ctx.lists.get(PL)).toEqual([spotifyId(1)]);
    expect(await ctx.state.listSynced(2027)).toEqual([]);
  });

  it('si la resolución consume el margen, no escribe y lo informa', async () => {
    const clock = { ms: Date.parse('2027-01-02T12:00:00Z') };
    const ctx = setup(
      days(1, 1),
      [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1)],
      '2027-01-02T12:00:00Z',
      fakePlaylists({ [PL]: [spotifyId(1)] }),
    );
    ctx.deps.now = () => new Date(clock.ms);
    const slow = ctx.deps.resolveEdition;
    // Cada resolución tarda 40 s: tras la segunda ya no hay margen para escribir.
    ctx.deps.resolveEdition = (item, scope) => {
      clock.ms += 40_000;
      return slow(item, scope);
    };

    await expect(
      syncPlaylists(ctx.deps, { deadlineMs: clock.ms + 100_000 }),
    ).rejects.toBeInstanceOf(WriteBudgetExhaustedError);

    expect(ctx.lists.get(PL)).toEqual([spotifyId(1)]);
    expect((await ctx.state.listSynced(2027)).some((e) => e.extraId === 'ext_a')).toBe(false);
  });

  it('ante una escritura ambigua conserva el candado y la siguiente ejecución adopta sin duplicar', async () => {
    const playlists = fakePlaylists({ [PL]: [spotifyId(1)] });
    playlists.failOn(1, new AmbiguousSpotifyWriteError('add', new Error('timeout')));
    const now = { value: '2027-01-02T12:00:00Z' };
    const ctx = setup(
      days(1, 1),
      [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1)],
      now.value,
      playlists,
    );
    ctx.deps.now = () => at(now.value);

    await expect(syncPlaylists(ctx.deps)).rejects.toBeInstanceOf(AmbiguousSpotifyWriteError);
    const blocked = await syncPlaylists(ctx.deps);
    expect(blocked.skippedLocked).toEqual([2027]);

    now.value = new Date(Date.parse(now.value) + LOCK_TTL_MS).toISOString();
    const report = await syncPlaylists(ctx.deps);

    // La ordinaria ya estaba y se registró antes de escribir; la extraordinaria se resuelve otra
    // vez, se encuentra en la playlist real y se adopta: nunca se reenvía a ciegas.
    expect(report.years[0]?.adopted).toEqual(['2027-01-01#ext_a']);
    expect(report.years[0]?.added).toEqual([]);
    expect(ctx.lists.get(PL)).toEqual([spotifyId(1), extraTrack(1)]);
  });

  it('si cambia la resolución de una extraordinaria registrada, la informa y no toca nada', async () => {
    const ctx = setup(
      days(1, 1),
      [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1)],
      '2027-01-02T12:00:00Z',
    );
    await syncPlaylists(ctx.deps);
    ctx.resolver.set('e1', { kind: 'available', trackId: extraTrack(2) });
    ctx.spies.addTracks.mockClear();

    const report = await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([spotifyId(1), extraTrack(1)]);
    expect(ctx.spies.addTracks).not.toHaveBeenCalled();
    expect(ctx.spies.removeTracks).not.toHaveBeenCalled();
    expect(report.years[0]?.drift).toEqual([
      { key: '2027-01-01#ext_a', verdict: 'not-in-playlist' },
    ]);
  });

  it('una extraordinaria ambigua se omite y se informa sin registrarla', async () => {
    const ctx = setup(
      days(1, 1),
      [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1)],
      '2027-01-02T12:00:00Z',
    );
    ctx.resolver.set('e1', { kind: 'ambiguous', reasons: ['other-version'] });

    const report = await syncPlaylists(ctx.deps);

    expect(report.years[0]?.unresolved).toEqual([
      { key: '2027-01-01#ext_a', verdict: 'ambiguous' },
    ]);
    expect(ctx.lists.get(PL)).toEqual([spotifyId(1)]);
    expect((await ctx.state.listSynced(2027)).some((e) => e.extraId === 'ext_a')).toBe(false);
  });

  it('una extraordinaria del 31 de diciembre va a la playlist de su año', async () => {
    const ctx = setup(
      [edition('2027-12-31', 1), edition('2028-01-01', 2)],
      [extra('2027-12-31', 'ext_a', '2027-12-31T23:30:00.000Z', 1)],
      '2028-01-02T12:00:00Z',
    );

    await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([spotifyId(1), extraTrack(1)]);
    expect(ctx.lists.get('id-Daywave 2028')).toEqual([spotifyId(2)]);
  });

  it('el dry-run informa las extraordinarias sin escribir nada', async () => {
    const ctx = setup(
      days(1, 1),
      [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1)],
      '2027-01-02T12:00:00Z',
      fakePlaylists({ [PL]: [spotifyId(1)] }),
    );
    await ctx.state.savePlaylist({ year: 2027, playlistId: PL, url: 'u', createdAt: 'c' });

    const report = await syncPlaylists(ctx.deps, { dryRun: true });

    expect(report.years[0]?.added).toEqual(['2027-01-01#ext_a']);
    expect(ctx.spies.addTracks).not.toHaveBeenCalled();
    expect(await ctx.state.listSynced(2027)).toEqual([]);
  });

  it('sin fuente de extraordinarias se comporta como antes', async () => {
    const ctx = setup(days(1, 2), [], '2027-01-03T12:00:00Z');
    const withoutExtras: SyncDependencies = { ...ctx.deps };
    delete withoutExtras.extras;

    const report = await syncPlaylists(withoutExtras);

    expect(report.years[0]?.added).toEqual(['2027-01-01', '2027-01-02']);
  });

  it('un fallo al leer las extraordinarias detiene la ejecución antes de escribir', async () => {
    const ctx = setup(days(1, 1), [], '2027-01-02T12:00:00Z');
    ctx.extrasSource.listForPlaylist.mockRejectedValueOnce(new Error('dynamo unavailable'));

    await expect(syncPlaylists(ctx.deps)).rejects.toThrow('dynamo unavailable');
    expect(ctx.spies.addTracks).not.toHaveBeenCalled();
  });
});

describe('extraordinarias con el cliente real de Spotify simulado', () => {
  it('respeta un 429: espera Retry-After y agrega la extraordinaria una sola vez', async () => {
    const PLAYLIST_ID = 'pl00000000000000000001';
    const playlist: string[] = [spotifyId(1)];
    const clock = { ms: Date.parse('2027-01-02T12:00:00Z') };
    let throttled = false;
    const posts: string[][] = [];
    const fetchMock = vi.fn((url: string, init: RequestInit) => {
      const { pathname, searchParams } = new URL(url);
      const path = pathname.replace(/^\/v1/, '');
      const method = init.method ?? 'GET';
      if (method === 'POST') {
        if (!throttled) {
          throttled = true;
          return Promise.resolve(
            new Response('{}', { status: 429, headers: { 'retry-after': '2' } }),
          );
        }
        const body = JSON.parse(String(init.body)) as { uris: string[]; position?: number };
        const ids = body.uris.map((uri) => uri.replace('spotify:track:', ''));
        posts.push(ids);
        playlist.splice(body.position ?? playlist.length, 0, ...ids);
        return Promise.resolve(new Response(JSON.stringify({ snapshot_id: 's' }), { status: 201 }));
      }
      if (path === '/me') return Promise.resolve(new Response(JSON.stringify({ id: 'owner' })));
      const offset = Number(searchParams.get('offset') ?? 0);
      const items = playlist
        .slice(offset, offset + 50)
        .map((id) => ({ item: { type: 'track', id } }));
      return Promise.resolve(
        new Response(JSON.stringify({ items, total: playlist.length, next: null })),
      );
    });
    const state = new InMemoryPlaylistState();
    await state.savePlaylist({ year: 2027, playlistId: PLAYLIST_ID, url: 'u', createdAt: 'c' });
    const sleep = vi.fn((ms: number) => {
      clock.ms += ms;
      return Promise.resolve();
    });

    const report = await syncPlaylists({
      tracks: new InMemoryTrackRepository([edition('2027-01-01', 1)]),
      extras: source([extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1)]),
      state,
      playlists: createSpotifyPlaylistClient({
        tokens: { getAccessToken: () => Promise.resolve('owner-token') },
        policy: DEFAULT_HTTP_POLICY,
        http: { fetch: fetchMock as unknown as typeof fetch, sleep, random: () => 0.5 },
      }),
      resolveEdition: fakeResolver().resolveEdition,
      now: () => new Date(clock.ms),
    });

    expect(sleep.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(2000);
    expect(posts).toEqual([[extraTrack(1)]]);
    expect(playlist).toEqual([spotifyId(1), extraTrack(1)]);
    expect(report.years[0]?.added).toEqual(['2027-01-01#ext_a']);
  });
});

describe('createExtraPlaylistSource', () => {
  it('toma del dominio solo identidad, instante y grabación propia, también de las futuras', async () => {
    const stored = {
      id: 'ext_AAAAAAAAAAAA',
      editionDate: '2027-03-10',
      publishAt: '2027-03-10T15:00:00.000Z',
      workId: 'w1',
      recordingId: 'r1',
      // Campos legados de Spotify en el registro guardado: nunca se copian.
      spotifyTrackId: extraTrack(1),
      spotifyUrl: `https://open.spotify.com/track/${extraTrack(1)}`,
      title: 'Title',
      request: { reason: 'motivo interno', actor: 'mati' },
    };
    const reader = { listExtras: vi.fn(() => Promise.resolve([stored])) };

    const listed = await createExtraPlaylistSource(reader).listForPlaylist();

    expect(listed).toEqual([
      {
        date: '2027-03-10',
        id: 'ext_AAAAAAAAAAAA',
        publishAt: '2027-03-10T15:00:00.000Z',
        workId: 'w1',
        recordingId: 'r1',
      },
    ]);
    expect(JSON.stringify(listed)).not.toMatch(SPOTIFY_TRACE);
    expect(reader.listExtras).toHaveBeenCalledWith();
  });
});

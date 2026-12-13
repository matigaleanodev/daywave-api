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
  type SpotifyPlaylistClient,
} from '../../src/spotify/playlist-client.ts';
import { DEFAULT_HTTP_POLICY } from '../../src/shared/resilient-fetch.ts';
import { InMemoryTrackRepository } from '../../src/tracks/in-memory-repository.ts';
import type { DailyTrack } from '../../src/tracks/types.ts';
import { preparedTrack, spotifyId } from '../support/music.ts';

const at = (iso: string) => new Date(iso);
const PL = 'id-Daywave 2027';

/** Cliente sintético: nunca llama a Spotify. `failOn` simula un fallo en el n-ésimo POST. */
function fakePlaylists(initial: Record<string, (string | null)[]> = {}) {
  const lists = new Map<string, (string | null)[]>(Object.entries(initial));
  const failures: { onCall: number; error: Error }[] = [];
  let posts = 0;
  const client = {
    findOwnedByName: vi.fn((name: string) =>
      Promise.resolve(
        lists.has(`id-${name}`)
          ? { id: `id-${name}`, url: `https://open.spotify.com/playlist/id-${name}` }
          : null,
      ),
    ),
    create: vi.fn(({ name }: { name: string }) => {
      lists.set(`id-${name}`, []);
      return Promise.resolve({
        id: `id-${name}`,
        url: `https://open.spotify.com/playlist/id-${name}`,
      });
    }),
    listItems: vi.fn((id: string) => Promise.resolve([...(lists.get(id) ?? [])])),
    addTracks: vi.fn(
      (id: string, ids: readonly string[], position?: number, guard?: (n: number) => void) => {
        guard?.(0);
        posts += 1;
        const failure = failures.find((item) => item.onCall === posts);
        if (failure && failure.error instanceof AmbiguousSpotifyWriteError) {
          // La escritura se aplicó, pero la respuesta se perdió.
          const list = [...(lists.get(id) ?? [])];
          list.splice(position ?? list.length, 0, ...ids);
          lists.set(id, list);
          return Promise.reject(failure.error);
        }
        if (failure) return Promise.reject(failure.error);
        const list = [...(lists.get(id) ?? [])];
        list.splice(position ?? list.length, 0, ...ids);
        lists.set(id, list);
        return Promise.resolve();
      },
    ),
  };
  return {
    client: client as unknown as SpotifyPlaylistClient,
    lists,
    spies: client,
    failOn: (onCall: number, error: Error) => failures.push({ onCall, error }),
  };
}

const extraTrack = (n: number) => spotifyId(900 + n);

const extra = (
  date: string,
  id: string,
  publishAt: string,
  n: number,
  overrides: Partial<PlaylistExtra> = {},
): PlaylistExtra => ({ date, id, publishAt, spotifyTrackId: extraTrack(n), ...overrides });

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
  const deps: SyncDependencies = {
    tracks: new InMemoryTrackRepository(tracks),
    extras: extrasSource,
    state,
    playlists: playlists.client,
    now: () => at(now),
  };
  return { deps, state, extrasSource, ...playlists };
}

const days = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) =>
    preparedTrack(`2027-01-${String(from + index).padStart(2, '0')}`, from + index),
  );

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
    expect(report.skippedIncomplete).not.toContain('2027-01-02#ext_a');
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
    expect(synced.find((entry) => entry.date === '2027-01-01' && !entry.extraId)).toMatchObject({
      spotifyTrackId: spotifyId(1),
      origin: 'added',
    });
    expect(synced.find((entry) => entry.extraId === 'ext_a')).toMatchObject({
      date: '2027-01-01',
      extraId: 'ext_a',
      spotifyTrackId: extraTrack(1),
      origin: 'added',
    });
    expect(synced).toHaveLength(3);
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
        .map(({ date, spotifyTrackId, origin }) => ({ date, spotifyTrackId, origin }));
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
    expect(report.years[0]?.external).toBe(2);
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
      [
        extra('2027-01-02', 'ext_a', '2027-01-02T18:00:00.000Z', 0, {
          spotifyTrackId: spotifyId(1),
        }),
      ],
      '2027-01-03T12:00:00Z',
    );

    await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([spotifyId(1), spotifyId(2)]);
  });

  it('informa como incompleta una extraordinaria publicada sin enlace de reproducción', async () => {
    const ctx = setup(
      days(1, 1),
      [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1, { spotifyTrackId: '' })],
      '2027-01-02T12:00:00Z',
    );

    const report = await syncPlaylists(ctx.deps);

    expect(report.skippedIncomplete).toEqual(['2027-01-01#ext_a']);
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
    expect(await ctx.state.listSynced(2027)).toEqual([]);

    const report = await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([
      spotifyId(1),
      extraTrack(1),
      spotifyId(2),
      spotifyId(3),
      extraTrack(3),
    ]);
    expect(report.years[0]?.added).toEqual(['2027-01-03#ext_c']);
    expect(report.years[0]?.adopted).toEqual(
      expect.arrayContaining(['2027-01-01#ext_a', '2027-01-02']),
    );
  });

  it('sin margen de escritura corta antes de agregar la extraordinaria y no registra nada', async () => {
    const ctx = setup(
      days(1, 1),
      [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1)],
      '2027-01-02T12:00:00Z',
      fakePlaylists({ [PL]: [spotifyId(1)] }),
    );

    await expect(
      syncPlaylists(ctx.deps, { deadlineMs: Date.parse('2027-01-02T12:00:10Z') }),
    ).rejects.toBeInstanceOf(WriteBudgetExhaustedError);

    expect(ctx.lists.get(PL)).toEqual([spotifyId(1)]);
    expect(await ctx.state.listSynced(2027)).toEqual([]);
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

    // La ordinaria previa tampoco llegó a registrarse en la ejecución cortada.
    expect(report.years[0]?.adopted).toEqual(['2027-01-01', '2027-01-01#ext_a']);
    expect(report.years[0]?.added).toEqual([]);
    expect(ctx.lists.get(PL)).toEqual([spotifyId(1), extraTrack(1)]);
  });

  it('si cambia el enlace de una extraordinaria agrega el nuevo y nunca quita el anterior solo', async () => {
    const ctx = setup(
      days(1, 1),
      [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1)],
      '2027-01-02T12:00:00Z',
    );
    await syncPlaylists(ctx.deps);
    ctx.extrasSource.items = [extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 2)];

    const report = await syncPlaylists(ctx.deps);

    // Como en las ordinarias: el ID anterior queda como ajeno y el nuevo va detrás de la ordinaria.
    expect(ctx.lists.get(PL)).toEqual([spotifyId(1), extraTrack(2), extraTrack(1)]);
    expect(report.years[0]).toMatchObject({
      added: ['2027-01-01#ext_a'],
      relinked: ['2027-01-01#ext_a'],
      keptPrevious: [{ date: '2027-01-01', extraId: 'ext_a', reason: 'unverified-occurrence' }],
    });
    expect(
      (await ctx.state.listSynced(2027)).find((entry) => entry.extraId === 'ext_a'),
    ).toMatchObject({
      spotifyTrackId: extraTrack(2),
      leftovers: [{ spotifyTrackId: extraTrack(1), origin: 'added' }],
    });
  });

  it('una extraordinaria del 31 de diciembre va a la playlist de su año', async () => {
    const ctx = setup(
      [preparedTrack('2027-12-31', 1), preparedTrack('2028-01-01', 2)],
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
      tracks: new InMemoryTrackRepository([preparedTrack('2027-01-01', 1)]),
      extras: source([extra('2027-01-01', 'ext_a', '2027-01-01T18:00:00.000Z', 1)]),
      state,
      playlists: createSpotifyPlaylistClient({
        tokens: { getAccessToken: () => Promise.resolve('owner-token') },
        policy: DEFAULT_HTTP_POLICY,
        http: { fetch: fetchMock as unknown as typeof fetch, sleep, random: () => 0.5 },
      }),
      now: () => new Date(clock.ms),
    });

    expect(sleep.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(2000);
    expect(posts).toEqual([[extraTrack(1)]]);
    expect(playlist).toEqual([spotifyId(1), extraTrack(1)]);
    expect(report.years[0]?.added).toEqual(['2027-01-01#ext_a']);
  });
});

describe('createExtraPlaylistSource', () => {
  it('toma del dominio solo identidad, instante y enlace, también de las futuras', async () => {
    const stored = {
      id: 'ext_AAAAAAAAAAAA',
      editionDate: '2027-03-10',
      publishAt: '2027-03-10T15:00:00.000Z',
      spotifyTrackId: extraTrack(1),
      title: 'Title',
      request: { reason: 'motivo interno', actor: 'mati' },
    };
    const reader = { listExtras: vi.fn(() => Promise.resolve([stored])) };

    await expect(createExtraPlaylistSource(reader).listForPlaylist()).resolves.toEqual([
      {
        date: '2027-03-10',
        id: 'ext_AAAAAAAAAAAA',
        publishAt: '2027-03-10T15:00:00.000Z',
        spotifyTrackId: extraTrack(1),
      },
    ]);
    expect(reader.listExtras).toHaveBeenCalledWith();
  });
});

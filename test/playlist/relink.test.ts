import { describe, expect, it, vi } from 'vitest';
import { InMemoryPlaylistState } from '../../src/playlist/state.ts';
import { LOCK_TTL_MS, syncPlaylists, type SyncDependencies } from '../../src/playlist/sync.ts';
import {
  AmbiguousSpotifyWriteError,
  type SpotifyPlaylistClient,
} from '../../src/spotify/playlist-client.ts';
import { InMemoryTrackRepository } from '../../src/tracks/in-memory-repository.ts';
import type { DailyTrack } from '../../src/tracks/types.ts';
import { preparedTrack, spotifyId } from '../support/music.ts';

const PL = 'id-Daywave 2027';
const NOW = '2027-01-04T12:30:00Z'; // última elegible: 2027-01-03
const MANUAL = 'manual000000000000001';

/** Spotify simulado: quitar por URI saca todas las apariciones, como la API. */
function fakePlaylists(initial: Record<string, (string | null)[]> = {}) {
  const lists = new Map<string, (string | null)[]>(Object.entries(initial));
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
        const list = [...(lists.get(id) ?? [])];
        list.splice(position ?? list.length, 0, ...ids);
        lists.set(id, list);
        return Promise.resolve();
      },
    ),
    removeTracks: vi.fn((id: string, ids: readonly string[], guard?: (n: number) => void) => {
      guard?.(0);
      lists.set(
        id,
        (lists.get(id) ?? []).filter((item) => item === null || !ids.includes(item)),
      );
      return Promise.resolve();
    }),
  };
  return { client: client as unknown as SpotifyPlaylistClient, lists, spies: client };
}

function setup(tracks: DailyTrack[], playlists = fakePlaylists()) {
  const state = new InMemoryPlaylistState();
  const clock = { now: new Date(NOW) };
  const deps: SyncDependencies = {
    tracks: new InMemoryTrackRepository(tracks),
    state,
    playlists: playlists.client,
    now: () => clock.now,
  };
  const withTracks = (next: DailyTrack[]): SyncDependencies => ({
    ...deps,
    tracks: new InMemoryTrackRepository(next),
  });
  const entry = async (date: string) =>
    (await state.listSynced(2027)).find((item) => item.date === date);
  return { deps, state, clock, withTracks, entry, ...playlists };
}

const day = (date: string, n: number) => preparedTrack(date, n);
const base = [day('2027-01-01', 1), day('2027-01-02', 2), day('2027-01-03', 3)];
const relinked = [base[0]!, day('2027-01-02', 22), base[2]!];

describe('corrección de enlaces en la playlist', () => {
  it('registra el origen: lo que agrega Daywave queda como added', async () => {
    const ctx = setup(base);
    await syncPlaylists(ctx.deps);
    expect(await ctx.entry('2027-01-02')).toMatchObject({
      spotifyTrackId: spotifyId(2),
      origin: 'added',
    });
  });

  it('quita el ID que Daywave agregó y pone el nuevo en su lugar, sin tocar lo manual', async () => {
    const ctx = setup(base);
    await syncPlaylists(ctx.deps);
    ctx.lists.set(PL, [...(ctx.lists.get(PL) ?? []), MANUAL, null]);

    const report = await syncPlaylists(ctx.withTracks(relinked));

    expect(ctx.lists.get(PL)).toEqual([spotifyId(1), spotifyId(22), spotifyId(3), MANUAL, null]);
    expect(ctx.spies.removeTracks).toHaveBeenCalledTimes(1);
    expect(ctx.spies.removeTracks).toHaveBeenCalledWith(PL, [spotifyId(2)], expect.any(Function));
    expect(report.years[0]).toMatchObject({
      added: ['2027-01-02'],
      relinked: ['2027-01-02'],
      keptPrevious: [],
    });
    expect(await ctx.entry('2027-01-02')).toEqual({
      date: '2027-01-02',
      spotifyTrackId: spotifyId(22),
      syncedAt: expect.any(String) as string,
      origin: 'added',
    });
  });

  it('no quita un ID que sigue siendo el enlace de una fecha todavía no elegible', async () => {
    const ctx = setup(base);
    await syncPlaylists(ctx.deps);
    // El ID viejo del 2 pasa a ser el enlace del 10, que todavía no terminó en todas las zonas.
    const report = await syncPlaylists(ctx.withTracks([...relinked, day('2027-01-10', 2)]));
    expect(ctx.spies.removeTracks).not.toHaveBeenCalled();
    expect(ctx.lists.get(PL)).toContain(spotifyId(2));
    expect(report.years[0]).toMatchObject({ relinked: [], keptPrevious: [] });
  });

  it('si alguien agrega el mismo ID mientras se escribe, no se quita ninguna copia', async () => {
    const ctx = setup(base);
    await syncPlaylists(ctx.deps);
    const add = ctx.spies.addTracks.getMockImplementation()!;
    ctx.spies.addTracks.mockImplementationOnce((id, ids, position, guard) => {
      const result = add(id, ids, position, guard);
      // Una incorporación manual del mismo ID entre la lectura inicial y el borrado.
      ctx.lists.set(id, [...(ctx.lists.get(id) ?? []), spotifyId(2)]);
      return result;
    });

    const report = await syncPlaylists(ctx.withTracks(relinked));

    expect(ctx.spies.removeTracks).not.toHaveBeenCalled();
    expect(ctx.lists.get(PL)?.filter((item) => item === spotifyId(2))).toHaveLength(2);
    expect(report.years[0]).toMatchObject({
      keptPrevious: [{ date: '2027-01-02', reason: 'duplicated' }],
    });
    expect((await ctx.entry('2027-01-02'))?.leftovers).toEqual([
      { spotifyTrackId: spotifyId(2), origin: 'added' },
    ]);
  });

  it('después de corregir, una segunda ejecución no escribe nada', async () => {
    const ctx = setup(base);
    await syncPlaylists(ctx.deps);
    await syncPlaylists(ctx.withTracks(relinked));
    ctx.spies.addTracks.mockClear();
    ctx.spies.removeTracks.mockClear();

    const again = await syncPlaylists(ctx.withTracks(relinked));

    expect(again.years).toEqual([]);
    expect(ctx.spies.addTracks).not.toHaveBeenCalled();
    expect(ctx.spies.removeTracks).not.toHaveBeenCalled();
  });

  it('si el ID viejo ya no está (quitado a mano), solo actualiza el registro', async () => {
    const ctx = setup(base);
    await syncPlaylists(ctx.deps);
    ctx.lists.set(PL, [spotifyId(1), spotifyId(3)]);

    const report = await syncPlaylists(ctx.withTracks(relinked));

    expect(ctx.spies.removeTracks).not.toHaveBeenCalled();
    expect(ctx.lists.get(PL)).toEqual([spotifyId(1), spotifyId(22), spotifyId(3)]);
    expect(report.years[0]?.relinked).toEqual([]);
    expect(await ctx.entry('2027-01-02')).toMatchObject({ spotifyTrackId: spotifyId(22) });
  });

  describe('comportamiento seguro cuando no se puede distinguir lo propio de lo manual', () => {
    it('un ID adoptado (ya estaba antes de registrarlo) no se quita y se informa', async () => {
      const ctx = setup(base, fakePlaylists({ [PL]: [spotifyId(1), spotifyId(2)] }));
      await syncPlaylists(ctx.deps); // adopta 1 y 2, agrega 3
      expect(await ctx.entry('2027-01-02')).toMatchObject({ origin: 'adopted' });

      const report = await syncPlaylists(ctx.withTracks(relinked));

      expect(ctx.spies.removeTracks).not.toHaveBeenCalled();
      expect(ctx.lists.get(PL)).toEqual([spotifyId(1), spotifyId(22), spotifyId(2), spotifyId(3)]);
      expect(report.years[0]?.keptPrevious).toEqual([{ date: '2027-01-02', reason: 'adopted' }]);
    });

    it('un registro viejo sin origen se trata como desconocido y no se quita', async () => {
      const ctx = setup(base, fakePlaylists({ [PL]: [spotifyId(1), spotifyId(2), spotifyId(3)] }));
      await ctx.state.savePlaylist({ year: 2027, playlistId: PL, url: 'u', createdAt: NOW });
      await ctx.state.markSynced(
        2027,
        base.map((track) => ({
          date: track.date,
          spotifyTrackId: track.spotifyTrackId,
          syncedAt: NOW,
        })),
      );

      const report = await syncPlaylists(ctx.withTracks(relinked));

      expect(ctx.spies.removeTracks).not.toHaveBeenCalled();
      expect(report.years[0]?.keptPrevious).toEqual([
        { date: '2027-01-02', reason: 'unknown-origin' },
      ]);
    });

    it('si el ID viejo aparece más de una vez no se quita: la API quitaría también la copia manual', async () => {
      const ctx = setup(base);
      await syncPlaylists(ctx.deps);
      ctx.lists.set(PL, [...(ctx.lists.get(PL) ?? []), spotifyId(2)]);

      const report = await syncPlaylists(ctx.withTracks(relinked));

      expect(ctx.spies.removeTracks).not.toHaveBeenCalled();
      expect(ctx.lists.get(PL)?.filter((id) => id === spotifyId(2))).toHaveLength(2);
      expect(report.years[0]?.keptPrevious).toEqual([{ date: '2027-01-02', reason: 'duplicated' }]);
    });

    it('si el ID viejo pasó a ser el enlace vigente de otra fecha no se quita ni se informa', async () => {
      const ctx = setup(base);
      await syncPlaylists(ctx.deps);
      // La fecha 2 pasa al 22 y la 3 pasa a usar el ID que antes tenía la 2.
      const swapped = [base[0]!, day('2027-01-02', 22), day('2027-01-03', 2)];

      const report = await syncPlaylists(ctx.withTracks(swapped));

      expect(ctx.spies.removeTracks).toHaveBeenCalledWith(PL, [spotifyId(3)], expect.any(Function));
      expect(ctx.lists.get(PL)).toEqual([spotifyId(1), spotifyId(22), spotifyId(2)]);
      expect(report.years[0]?.keptPrevious).toEqual([]);
      expect((await ctx.entry('2027-01-02'))?.leftovers).toBeUndefined();
      expect(report.years[0]?.relinked).toEqual(['2027-01-03']);
    });

    it('lo que queda pendiente se sigue informando hasta que se quite a mano', async () => {
      const ctx = setup(base, fakePlaylists({ [PL]: [spotifyId(1), spotifyId(2)] }));
      await syncPlaylists(ctx.deps);
      await syncPlaylists(ctx.withTracks(relinked));

      const again = await syncPlaylists(ctx.withTracks(relinked));
      expect(again.years[0]?.keptPrevious).toEqual([{ date: '2027-01-02', reason: 'adopted' }]);
      expect(ctx.spies.addTracks).toHaveBeenCalledTimes(2); // no vuelve a agregar el 22

      ctx.lists.set(PL, [spotifyId(1), spotifyId(22), spotifyId(3)]); // Mati quita el 2
      const done = await syncPlaylists(ctx.withTracks(relinked));
      expect(done.years).toEqual([]);
      expect((await ctx.entry('2027-01-02'))?.leftovers).toBeUndefined();
    });
  });

  describe('recuperación', () => {
    it('agregó el nuevo pero falló al quitar el viejo: el reintento solo quita, sin duplicar', async () => {
      const ctx = setup(base);
      await syncPlaylists(ctx.deps);
      ctx.spies.removeTracks.mockRejectedValueOnce(new Error('spotify down'));

      await expect(syncPlaylists(ctx.withTracks(relinked))).rejects.toThrow('spotify down');
      expect(ctx.lists.get(PL)).toEqual([spotifyId(1), spotifyId(22), spotifyId(2), spotifyId(3)]);
      expect(await ctx.entry('2027-01-02')).toMatchObject({ spotifyTrackId: spotifyId(2) });

      ctx.spies.addTracks.mockClear();
      const retry = await syncPlaylists(ctx.withTracks(relinked));

      expect(ctx.spies.addTracks).not.toHaveBeenCalled();
      expect(ctx.lists.get(PL)).toEqual([spotifyId(1), spotifyId(22), spotifyId(3)]);
      expect(retry.years[0]?.relinked).toEqual(['2027-01-02']);
      expect(await ctx.entry('2027-01-02')).toMatchObject({ spotifyTrackId: spotifyId(22) });
    });

    it('un borrado ambiguo conserva el candado; al vencer, relee y no vuelve a borrar', async () => {
      const ctx = setup(base);
      await syncPlaylists(ctx.deps);
      ctx.spies.removeTracks.mockImplementationOnce((id: string, ids: readonly string[]) => {
        // Spotify lo aplicó pero la respuesta se perdió.
        ctx.lists.set(
          id,
          (ctx.lists.get(id) ?? []).filter((item) => item === null || !ids.includes(item)),
        );
        return Promise.reject(
          new AmbiguousSpotifyWriteError('Spotify remove playlist items', null),
        );
      });

      await expect(syncPlaylists(ctx.withTracks(relinked))).rejects.toBeInstanceOf(
        AmbiguousSpotifyWriteError,
      );
      const locked = await syncPlaylists(ctx.withTracks(relinked));
      expect(locked.skippedLocked).toEqual([2027]);

      ctx.clock.now = new Date(Date.parse(NOW) + LOCK_TTL_MS + 1);
      const after = await syncPlaylists(ctx.withTracks(relinked));

      expect(ctx.spies.removeTracks).toHaveBeenCalledTimes(1);
      expect(after.years).toEqual([]);
      expect(ctx.lists.get(PL)).toEqual([spotifyId(1), spotifyId(22), spotifyId(3)]);
      expect(await ctx.entry('2027-01-02')).toMatchObject({ spotifyTrackId: spotifyId(22) });
    });

    it('el dry-run informa la corrección sin escribir', async () => {
      const ctx = setup(base);
      await syncPlaylists(ctx.deps);
      const before = await ctx.state.listSynced(2027);

      const report = await syncPlaylists(ctx.withTracks(relinked), { dryRun: true });

      expect(report.years[0]).toMatchObject({ added: ['2027-01-02'], relinked: ['2027-01-02'] });
      expect(ctx.spies.removeTracks).not.toHaveBeenCalled();
      expect(ctx.lists.get(PL)).toEqual([spotifyId(1), spotifyId(2), spotifyId(3)]);
      expect(await ctx.state.listSynced(2027)).toEqual(before);
    });
  });
});

/**
 * Corrección de enlaces sin IDs guardados (cero persistencia). Antes la sincronización guardaba el
 * ID anterior de cada fecha y podía quitarlo; ahora no hay ID anterior que comparar, así que nunca
 * se quita nada de la playlist: si la canción registrada de una edición ya no aparece (se borró a
 * mano o la resolución cambió), se informa como deriva para revisión manual y no se re-agrega sola.
 */
import { describe, expect, it } from 'vitest';
import { InMemoryPlaylistState } from '../../src/playlist/state.ts';
import { syncPlaylists, type SyncDependencies } from '../../src/playlist/sync.ts';
import { InMemoryTrackRepository } from '../../src/tracks/in-memory-repository.ts';
import { at, edition, fakePlaylists, fakeResolver, SPOTIFY_TRACE, trackId } from './support.ts';

const PL = 'id-Daywave 2027';
const NOW = '2027-01-04T12:30:00Z'; // última elegible: 2027-01-03
const MANUAL = trackId(777);

const base = [edition('2027-01-01', 1), edition('2027-01-02', 2), edition('2027-01-03', 3)];

async function synced(playlists = fakePlaylists()) {
  const state = new InMemoryPlaylistState();
  const resolver = fakeResolver();
  const deps: SyncDependencies = {
    tracks: new InMemoryTrackRepository(base),
    state,
    playlists: playlists.client,
    resolveEdition: resolver.resolveEdition,
    now: () => at(NOW),
  };
  await syncPlaylists(deps);
  playlists.spies.addTracks.mockClear();
  return { deps, state, resolver, ...playlists };
}

describe('corrección de enlaces sin IDs guardados', () => {
  it('si una edición registrada ahora resuelve a otra versión, no agrega ni quita: informa deriva', async () => {
    const ctx = await synced();
    ctx.resolver.set('r2', { kind: 'available', trackId: trackId(22) });

    const report = await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
    expect(ctx.spies.addTracks).not.toHaveBeenCalled();
    expect(ctx.spies.removeTracks).not.toHaveBeenCalled();
    expect(report.years).toEqual([
      expect.objectContaining({
        added: [],
        drift: [{ key: '2027-01-02', verdict: 'not-in-playlist' }],
      }),
    ]);
    expect(JSON.stringify(report)).not.toMatch(SPOTIFY_TRACE);
  });

  it('si alguien pone a mano la versión nueva, la deriva desaparece sin escribir nada', async () => {
    const ctx = await synced();
    ctx.resolver.set('r2', { kind: 'available', trackId: trackId(22) });
    ctx.lists.set(PL, [trackId(1), trackId(22), trackId(3)]);

    const report = await syncPlaylists(ctx.deps);

    expect(report.years).toEqual([]);
    expect(ctx.spies.addTracks).not.toHaveBeenCalled();
  });

  it('conserva las copias manuales y las canciones ajenas: nada se quita nunca', async () => {
    const ctx = await synced(fakePlaylists({ [PL]: [MANUAL] }));
    ctx.lists.set(PL, [MANUAL, trackId(1), MANUAL, trackId(3)]);

    const report = await syncPlaylists(ctx.deps);

    expect(ctx.lists.get(PL)).toEqual([MANUAL, trackId(1), MANUAL, trackId(3)]);
    expect(ctx.spies.removeTracks).not.toHaveBeenCalled();
    expect(report.years[0]?.drift).toEqual([{ key: '2027-01-02', verdict: 'not-in-playlist' }]);
  });

  it('una edición registrada que ya no se puede resolver se informa sin tocar la playlist', async () => {
    const ctx = await synced();
    ctx.resolver.set('r3', { kind: 'unavailable', reason: 'not-found' });

    const report = await syncPlaylists(ctx.deps);

    expect(report.years[0]?.drift).toEqual([{ key: '2027-01-03', verdict: 'unavailable' }]);
    expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
  });

  it('el registro sigue sin datos de Spotify después de una corrección', async () => {
    const ctx = await synced();
    ctx.resolver.set('r2', { kind: 'available', trackId: trackId(22) });
    await syncPlaylists(ctx.deps);

    const state = await ctx.state.listSynced(2027);
    expect(state.map((entry) => Object.keys(entry).sort())).toEqual([
      ['date', 'origin', 'syncedAt'],
      ['date', 'origin', 'syncedAt'],
      ['date', 'origin', 'syncedAt'],
    ]);
  });
});

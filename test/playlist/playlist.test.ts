import { describe, expect, it } from 'vitest';
import {
  isEligibleForPlaylist,
  isExtraEligibleForPlaylist,
  lastEligibleDate,
  playlistName,
  playlistYear,
} from '../../src/playlist/eligibility.ts';
import type { EditionResolution } from '../../src/playlist/resolve-edition.ts';
import { InMemoryPlaylistState } from '../../src/playlist/state.ts';
import {
  DRIFT_CHECKS_PER_RUN,
  LOCK_TTL_MS,
  syncPlaylists,
  WriteBudgetExhaustedError,
  type SyncDependencies,
} from '../../src/playlist/sync.ts';
import { AmbiguousSpotifyWriteError } from '../../src/spotify/playlist-client.ts';
import { InMemoryTrackRepository } from '../../src/tracks/in-memory-repository.ts';
import type { DailyTrack } from '../../src/tracks/types.ts';
import { at, edition, fakePlaylists, fakeResolver, SPOTIFY_TRACE, trackId } from './support.ts';

describe('corte de elegibilidad (D+1 12:00 UTC)', () => {
  it('a las 11:59:59 UTC todavía no terminó el día anterior en UTC-12', () => {
    expect(lastEligibleDate(at('2027-01-02T11:59:59Z'))).toBe('2026-12-31');
  });

  it('a las 12:00:00 UTC ya es elegible el día anterior', () => {
    expect(lastEligibleDate(at('2027-01-02T12:00:00Z'))).toBe('2027-01-01');
  });

  it('nunca incluye el día en curso ni uno futuro', () => {
    const now = at('2027-06-10T23:59:59Z');
    expect(lastEligibleDate(now)).toBe('2027-06-09');
    expect(isEligibleForPlaylist('2027-06-10', now)).toBe(false);
    expect(isEligibleForPlaylist('2027-06-11', now)).toBe(false);
    expect(isEligibleForPlaylist('2027-06-09', now)).toBe(true);
  });

  it('una extraordinaria necesita el corte de su fecha y su instante de publicación cumplido', () => {
    const extra = { date: '2027-06-09', publishAt: '2027-06-09T20:00:00Z' };
    expect(isExtraEligibleForPlaylist(extra, at('2027-06-10T11:59:59Z'))).toBe(false);
    expect(isExtraEligibleForPlaylist(extra, at('2027-06-10T12:00:00Z'))).toBe(true);
    expect(
      isExtraEligibleForPlaylist(
        { ...extra, publishAt: '2027-06-11T00:00:00Z' },
        at('2027-06-10T12:00:00Z'),
      ),
    ).toBe(false);
    expect(
      isExtraEligibleForPlaylist(
        { ...extra, publishAt: 'no es una fecha' },
        at('2027-07-01T00:00:00Z'),
      ),
    ).toBe(false);
  });

  it('antes del lanzamiento no hay nada elegible', () => {
    expect(isEligibleForPlaylist('2026-12-31', at('2027-03-01T00:00:00Z'))).toBe(false);
  });

  it('la playlist corresponde al año de la fecha editorial', () => {
    expect(playlistYear('2027-12-31')).toBe(2027);
    expect(playlistYear('2028-01-01')).toBe(2028);
    expect(playlistName(2028)).toBe('Daywave 2028');
  });
});

function setup(
  tracks: DailyTrack[],
  now: string,
  playlists = fakePlaylists(),
  resolver = fakeResolver(),
) {
  const state = new InMemoryPlaylistState();
  const deps: SyncDependencies = {
    tracks: new InMemoryTrackRepository(tracks),
    state,
    playlists: playlists.client,
    resolveEdition: resolver.resolveEdition,
    now: () => at(now),
  };
  return { deps, state, resolver, ...playlists };
}

const PL = 'id-Daywave 2027';
const day = (date: string, n: number, overrides: Partial<DailyTrack> = {}) =>
  edition(date, n, overrides);

describe('syncPlaylists', () => {
  const tracks = [
    day('2027-01-01', 1),
    day('2027-01-02', 2),
    day('2027-01-03', 3),
    day('2027-01-04', 4), // futura respecto de NOW
  ];
  const NOW = '2027-01-04T12:30:00Z'; // última elegible: 2027-01-03

  it('agrega solo días ya terminados, en orden cronológico, creando la playlist anual', async () => {
    const { deps, lists } = setup([...tracks].reverse(), NOW);
    const report = await syncPlaylists(deps);

    expect(report.lastEligible).toBe('2027-01-03');
    expect(report.years).toEqual([
      {
        year: 2027,
        playlistId: PL,
        wouldCreatePlaylist: false,
        added: ['2027-01-01', '2027-01-02', '2027-01-03'],
        adopted: [],
        shared: [],
        unresolved: [],
        deferred: [],
        appendedOutOfOrder: [],
        drift: [],
        playlistItems: 0,
      },
    ]);
    expect(lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
  });

  it('resuelve en el momento solo las ediciones elegibles, nunca la de hoy ni una futura', async () => {
    const ctx = setup(tracks, '2027-01-04T11:59:59Z'); // última elegible: 2027-01-02
    await syncPlaylists(ctx.deps);
    expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2)]);
    expect(ctx.resolver.calls).toEqual(['2027-01-01', '2027-01-02']);
  });

  it('el reporte y el estado solo llevan claves de edición: ningún ID ni URL de pista', async () => {
    const ctx = setup(tracks, NOW);
    const report = await syncPlaylists(ctx.deps);

    expect(JSON.stringify(report)).not.toMatch(SPOTIFY_TRACE);
    const synced = await ctx.state.listSynced(2027);
    expect(JSON.stringify(synced)).not.toMatch(SPOTIFY_TRACE);
    expect(synced).toEqual([
      { date: '2027-01-01', syncedAt: '2027-01-04T12:30:00.000Z', origin: 'added' },
      { date: '2027-01-02', syncedAt: '2027-01-04T12:30:00.000Z', origin: 'added' },
      { date: '2027-01-03', syncedAt: '2027-01-04T12:30:00.000Z', origin: 'added' },
    ]);
  });

  it('es idempotente: una segunda ejecución no escribe nada ni vuelve a resolver lo agregado', async () => {
    const ctx = setup(tracks, NOW);
    await syncPlaylists(ctx.deps);
    ctx.spies.addTracks.mockClear();
    ctx.spies.create.mockClear();
    ctx.resolver.calls.length = 0;

    const second = await syncPlaylists(ctx.deps);

    expect(second.years).toEqual([]);
    expect(ctx.spies.addTracks).not.toHaveBeenCalled();
    expect(ctx.spies.create).not.toHaveBeenCalled();
    expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
    // Solo la muestra de deriva vuelve a resolver lo registrado, nunca para agregar.
    expect(ctx.resolver.calls.length).toBeLessThanOrEqual(DRIFT_CHECKS_PER_RUN);
  });

  it('con un año entero registrado, una corrida diaria resuelve la nueva y una muestra acotada', async () => {
    const year = Array.from({ length: 200 }, (_, i) =>
      day(new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10), i + 1),
    );
    const ctx = setup(year.slice(0, 199), '2027-07-19T12:00:00Z');
    await syncPlaylists(ctx.deps, { maxResolutions: 500 });
    ctx.resolver.calls.length = 0;

    const next = { ...ctx.deps, tracks: new InMemoryTrackRepository(year) };
    const report = await syncPlaylists(
      { ...next, now: () => at('2027-07-20T12:00:00Z') },
      { maxResolutions: 500 },
    );

    expect(report.years[0]?.added).toEqual(['2027-07-19']);
    expect(ctx.resolver.calls[0]).toBe('2027-07-19');
    expect(ctx.resolver.calls.length).toBeLessThanOrEqual(1 + DRIFT_CHECKS_PER_RUN);
  });

  it('agrega solo lo nuevo cuando pasa un día', async () => {
    const ctx = setup(tracks, NOW);
    await syncPlaylists(ctx.deps);
    const later = { ...ctx.deps, now: () => at('2027-01-05T12:00:00Z') };

    const report = await syncPlaylists(later);

    expect(report.years[0]?.added).toEqual(['2027-01-04']);
    expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3), trackId(4)]);
  });

  it('recupera una caída entre escribir en Spotify y registrar: adopta sin duplicar', async () => {
    const playlists = fakePlaylists({ [PL]: [trackId(1), trackId(2)] });
    const ctx = setup(tracks, NOW, playlists);

    const report = await syncPlaylists(ctx.deps);

    expect(report.years[0]).toMatchObject({
      adopted: ['2027-01-01', '2027-01-02'],
      added: ['2027-01-03'],
    });
    expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
    expect(ctx.spies.create).not.toHaveBeenCalled(); // reutiliza la playlist existente
    expect(await ctx.state.listSynced(2027)).toEqual([
      expect.objectContaining({ date: '2027-01-01', origin: 'adopted' }),
      expect.objectContaining({ date: '2027-01-02', origin: 'adopted' }),
      expect.objectContaining({ date: '2027-01-03', origin: 'added' }),
    ]);
  });

  it('no duplica la playlist si se cayó tras crearla y antes de guardar su ID', async () => {
    const ctx = setup(tracks, NOW, fakePlaylists({ [PL]: [] }));
    await syncPlaylists(ctx.deps);
    expect(ctx.spies.create).not.toHaveBeenCalled();
    expect(await ctx.state.getPlaylist(2027)).toMatchObject({ playlistId: PL });
  });

  it('el dry-run sin playlist registrada no consulta Spotify ni escribe nada', async () => {
    const ctx = setup(tracks, NOW);
    const report = await syncPlaylists(ctx.deps, { dryRun: true });

    expect(report.dryRun).toBe(true);
    expect(report.years[0]).toMatchObject({
      wouldCreatePlaylist: true,
      added: ['2027-01-01', '2027-01-02', '2027-01-03'],
    });
    expect(ctx.resolver.resolveEdition).not.toHaveBeenCalled();
    expect(ctx.spies.create).not.toHaveBeenCalled();
    expect(ctx.spies.addTracks).not.toHaveBeenCalled();
    expect(await ctx.state.getPlaylist(2027)).toBeNull();
    expect(await ctx.state.listSynced(2027)).toEqual([]);
  });

  it('el dry-run con playlist registrada resuelve e informa sin escribir', async () => {
    const ctx = setup(tracks, NOW, fakePlaylists({ [PL]: [trackId(1)] }));
    await ctx.state.savePlaylist({ year: 2027, playlistId: PL, url: 'u', createdAt: 'c' });

    const report = await syncPlaylists(ctx.deps, { dryRun: true });

    expect(report.years[0]).toMatchObject({
      adopted: ['2027-01-01'],
      added: ['2027-01-02', '2027-01-03'],
    });
    expect(ctx.spies.addTracks).not.toHaveBeenCalled();
    expect(await ctx.state.listSynced(2027)).toEqual([]);
  });

  it('el cambio de año usa una playlist nueva y no mezcla años', async () => {
    const yearEnd = [day('2027-12-31', 1), day('2028-01-01', 2), day('2028-01-02', 3)];
    const ctx = setup(yearEnd, '2028-01-03T12:00:00Z'); // última elegible: 2028-01-02
    const report = await syncPlaylists(ctx.deps);

    expect(report.years.map((y) => y.year)).toEqual([2027, 2028]);
    expect(ctx.lists.get(PL)).toEqual([trackId(1)]);
    expect(ctx.lists.get('id-Daywave 2028')).toEqual([trackId(2), trackId(3)]);
  });

  it('el 31 de diciembre de 2027 no entra a la playlist 2028 ni 2027 antes del corte', async () => {
    const ctx = setup([day('2027-12-31', 1)], '2028-01-01T11:59:59Z');
    const report = await syncPlaylists(ctx.deps);
    expect(report.years).toEqual([]);
  });

  it('omite las ediciones incompletas elegibles y lo informa', async () => {
    const broken = day('2027-01-02', 2, { description: undefined });
    const ctx = setup([day('2027-01-01', 1), broken, day('2027-01-03', 3)], NOW);
    const report = await syncPlaylists(ctx.deps);

    expect(report.skippedIncomplete).toEqual(['2027-01-02']);
    expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(3)]);
  });

  it('ignora fechas previas al lanzamiento', async () => {
    const ctx = setup([day('2026-12-31', 9), day('2027-01-01', 1)], NOW);
    await syncPlaylists(ctx.deps);
    expect(ctx.lists.get(PL)).toEqual([trackId(1)]);
  });

  describe('resolución bajo demanda', () => {
    it('sin grabación propia se omite y se informa, sin resolver', async () => {
      const unlinked = day('2027-01-02', 2, { recordingId: undefined });
      const ctx = setup([day('2027-01-01', 1), unlinked, day('2027-01-03', 3)], NOW);

      const report = await syncPlaylists(ctx.deps);

      expect(report.skippedUnlinked).toEqual(['2027-01-02']);
      expect(ctx.resolver.calls).not.toContain('2027-01-02');
      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(3)]);
    });

    it('sin LINK propio (o sin la grabación en el catálogo) se omite, se informa y no se marca', async () => {
      const ctx = setup(tracks, NOW);
      ctx.resolver.set('r2', { kind: 'unlinked' });

      const report = await syncPlaylists(ctx.deps);

      expect(report.skippedUnlinked).toEqual(['2027-01-02']);
      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(3)]);
      expect((await ctx.state.listSynced(2027)).map((e) => e.date)).not.toContain('2027-01-02');
    });

    it.each<[string, EditionResolution]>([
      ['unavailable', { kind: 'unavailable', reason: 'not-playable' }],
      ['ambiguous', { kind: 'ambiguous', reasons: ['duration-mismatch'] }],
    ])(
      '%s: se omite, se informa con el veredicto propio, no se marca y se reintenta',
      async (verdict, resolution) => {
        const ctx = setup(tracks, NOW);
        ctx.resolver.set('r2', resolution);

        const report = await syncPlaylists(ctx.deps);

        expect(report.years[0]?.unresolved).toEqual([{ key: '2027-01-02', verdict }]);
        expect(JSON.stringify(report)).not.toContain('duration-mismatch');
        expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(3)]);
        expect((await ctx.state.listSynced(2027)).map((e) => e.date)).toEqual([
          '2027-01-01',
          '2027-01-03',
        ]);

        // Cuando vuelve a estar disponible, entra en su lugar cronológico.
        ctx.resolver.set('r2', { kind: 'available', trackId: trackId(2) });
        const retry = await syncPlaylists(ctx.deps);
        expect(retry.years[0]?.added).toEqual(['2027-01-02']);
        expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
      },
    );

    it.each(['timeout', 'rate-limited', 'auth', 'outage'] as const)(
      'una falla técnica (%s) corta el año sin escribir ni marcar nada y se reintenta',
      async (error) => {
        const ctx = setup(tracks, NOW, fakePlaylists({ [PL]: [] }));
        await ctx.state.savePlaylist({ year: 2027, playlistId: PL, url: 'u', createdAt: 'c' });
        ctx.resolver.set('r3', { kind: 'error', error });

        const report = await syncPlaylists(ctx.deps);

        expect(report.years[0]?.interrupted).toEqual({ stage: 'pending', verdict: error });
        expect(ctx.spies.listItems).not.toHaveBeenCalled();
        expect(ctx.spies.addTracks).not.toHaveBeenCalled();
        expect(await ctx.state.listSynced(2027)).toEqual([]);
        // El candado se libera: la próxima ejecución lo reintenta.
        expect(await ctx.state.acquireLock(2027, 'otro', at(NOW).getTime(), LOCK_TTL_MS)).toBe(
          true,
        );
        await ctx.state.releaseLock(2027, 'otro');

        ctx.resolver.set('r3', { kind: 'available', trackId: trackId(3) });
        await syncPlaylists(ctx.deps);
        expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
      },
    );

    it('dos ediciones que resuelven a la misma canción van una sola vez y ambas se registran', async () => {
      const ctx = setup([day('2027-01-01', 1), day('2027-01-02', 2)], NOW);
      ctx.resolver.set('r2', { kind: 'available', trackId: trackId(1) });

      const report = await syncPlaylists(ctx.deps);

      expect(ctx.lists.get(PL)).toEqual([trackId(1)]);
      expect(report.years[0]).toMatchObject({ added: ['2027-01-01'], shared: ['2027-01-02'] });
      expect(await ctx.state.listSynced(2027)).toEqual([
        expect.objectContaining({ date: '2027-01-01', origin: 'added' }),
        expect.objectContaining({ date: '2027-01-02', origin: 'adopted' }),
      ]);
      ctx.spies.addTracks.mockClear();
      await syncPlaylists(ctx.deps);
      expect(ctx.spies.addTracks).not.toHaveBeenCalled();
    });

    it('un atraso se pone al día de a tandas: lo que excede el tope queda para la próxima', async () => {
      const ctx = setup(tracks, NOW);

      const first = await syncPlaylists(ctx.deps, { maxResolutions: 2 });

      expect(first.years[0]).toMatchObject({
        added: ['2027-01-01', '2027-01-02'],
        deferred: ['2027-01-03'],
      });
      const second = await syncPlaylists(ctx.deps, { maxResolutions: 2 });
      expect(second.years[0]?.added).toEqual(['2027-01-03']);
      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
    });

    it('sin tiempo para resolver deja todo para la próxima sin escribir', async () => {
      const ctx = setup(tracks, NOW);
      const report = await syncPlaylists(ctx.deps, {
        deadlineMs: at(NOW).getTime() + 59_000,
      });
      expect(report.years[0]?.deferred).toEqual(['2027-01-01', '2027-01-02', '2027-01-03']);
      expect(ctx.spies.addTracks).not.toHaveBeenCalled();
    });
  });

  describe('orden cronológico sin IDs guardados', () => {
    it('una edición tardía va delante de su vecina posterior, resolviendo solo esa', async () => {
      const ctx = setup(
        [day('2027-01-01', 1), day('2027-01-03', 3), day('2027-01-04', 4)],
        '2027-01-05T12:00:00Z',
      );
      await syncPlaylists(ctx.deps);
      ctx.resolver.calls.length = 0;

      const late = {
        ...ctx.deps,
        tracks: new InMemoryTrackRepository([
          day('2027-01-01', 1),
          day('2027-01-02', 2),
          day('2027-01-03', 3),
          day('2027-01-04', 4),
        ]),
      };
      const report = await syncPlaylists(late);

      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3), trackId(4)]);
      expect(report.years[0]?.added).toEqual(['2027-01-02']);
      expect(report.years[0]?.appendedOutOfOrder).toEqual([]);
      expect(ctx.resolver.calls.slice(0, 2)).toEqual(['2027-01-02', '2027-01-03']);
    });

    it('si la vecina posterior no se encuentra, la tardía va al final y se informa', async () => {
      const ctx = setup(
        [day('2027-01-01', 1), day('2027-01-03', 3), day('2027-01-04', 4)],
        '2027-01-05T12:00:00Z',
      );
      await syncPlaylists(ctx.deps);
      ctx.lists.set(PL, [trackId(1), trackId(4)]); // borraron la del 3 a mano

      const report = await syncPlaylists({
        ...ctx.deps,
        tracks: new InMemoryTrackRepository([
          day('2027-01-01', 1),
          day('2027-01-02', 2),
          day('2027-01-03', 3),
          day('2027-01-04', 4),
        ]),
      });

      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(4), trackId(2)]);
      expect(report.years[0]).toMatchObject({
        added: ['2027-01-02'],
        appendedOutOfOrder: ['2027-01-02'],
        drift: [{ key: '2027-01-03', verdict: 'not-in-playlist' }],
      });
    });

    it('si el tope no alcanza para ubicar la tardía, queda para la próxima en vez de ir al final', async () => {
      const ctx = setup([day('2027-01-01', 1), day('2027-01-03', 3)], '2027-01-05T12:00:00Z');
      await syncPlaylists(ctx.deps);
      const late = {
        ...ctx.deps,
        tracks: new InMemoryTrackRepository([
          day('2027-01-01', 1),
          day('2027-01-02', 2),
          day('2027-01-03', 3),
        ]),
      };

      const first = await syncPlaylists(late, { maxResolutions: 1 });

      expect(first.years[0]).toMatchObject({ added: [], deferred: ['2027-01-02'] });
      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(3)]);
      expect((await ctx.state.listSynced(2027)).map((e) => e.date)).not.toContain('2027-01-02');

      await syncPlaylists(late, { maxResolutions: 2 });
      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
    });

    it('si la vecina no se puede resolver (ambigua) la tardía va al final y se informa', async () => {
      const ctx = setup([day('2027-01-01', 1), day('2027-01-03', 3)], '2027-01-05T12:00:00Z');
      await syncPlaylists(ctx.deps);
      ctx.resolver.set('r3', { kind: 'ambiguous', reasons: [] });

      const report = await syncPlaylists({
        ...ctx.deps,
        tracks: new InMemoryTrackRepository([
          day('2027-01-01', 1),
          day('2027-01-02', 2),
          day('2027-01-03', 3),
        ]),
      });

      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(3), trackId(2)]);
      expect(report.years[0]).toMatchObject({
        appendedOutOfOrder: ['2027-01-02'],
        drift: [{ key: '2027-01-03', verdict: 'ambiguous' }],
      });
    });

    it('una falla técnica al ubicar la tardía corta el año sin escribir', async () => {
      const ctx = setup([day('2027-01-01', 1), day('2027-01-03', 3)], '2027-01-05T12:00:00Z');
      await syncPlaylists(ctx.deps);
      ctx.spies.addTracks.mockClear();
      ctx.resolver.set('r3', { kind: 'error', error: 'outage' });

      const report = await syncPlaylists({
        ...ctx.deps,
        tracks: new InMemoryTrackRepository([
          day('2027-01-01', 1),
          day('2027-01-02', 2),
          day('2027-01-03', 3),
        ]),
      });

      expect(report.years[0]?.interrupted).toEqual({ stage: 'pending', verdict: 'outage' });
      expect(ctx.spies.addTracks).not.toHaveBeenCalled();
      expect((await ctx.state.listSynced(2027)).map((e) => e.date)).not.toContain('2027-01-02');
    });

    it('con un ítem sin ID (archivo local) la posición cuenta todos los ítems físicos', async () => {
      const ctx = setup(tracks, NOW, fakePlaylists({ [PL]: [null, trackId(1), trackId(3)] }));
      await syncPlaylists(ctx.deps);
      expect(ctx.lists.get(PL)).toEqual([null, trackId(1), trackId(2), trackId(3)]);
      expect(ctx.spies.addTracks).toHaveBeenCalledWith(PL, [trackId(2)], 2, expect.any(Function));
    });

    it('documenta la política: duplicados y orden existentes no se reparan ni se agrega nada extra', async () => {
      const ctx = setup(tracks, NOW, fakePlaylists({ [PL]: [trackId(3), trackId(1), trackId(1)] }));
      await syncPlaylists(ctx.deps);
      expect(ctx.lists.get(PL)?.filter((id) => id === trackId(1))).toHaveLength(2);
      expect(ctx.lists.get(PL)).toContain(trackId(2));
      expect(ctx.lists.get(PL)).toHaveLength(4);
    });
  });

  describe('deriva: nunca se quita ni se re-agrega sola', () => {
    it('una edición registrada borrada a mano se informa como deriva y no se vuelve a agregar', async () => {
      const ctx = setup(tracks, NOW);
      await syncPlaylists(ctx.deps);
      ctx.lists.set(PL, [trackId(1), trackId(3)]); // borraron la del 2
      ctx.spies.addTracks.mockClear();

      const report = await syncPlaylists(ctx.deps);

      expect(report.years[0]?.drift).toEqual([{ key: '2027-01-02', verdict: 'not-in-playlist' }]);
      expect(report.years[0]?.added).toEqual([]);
      expect(ctx.spies.addTracks).not.toHaveBeenCalled();
      expect(ctx.spies.removeTracks).not.toHaveBeenCalled();
      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(3)]);
    });

    it('si la resolución de una registrada cambió, se informa y no se toca nada', async () => {
      const ctx = setup(tracks, NOW);
      await syncPlaylists(ctx.deps);
      ctx.resolver.set('r2', { kind: 'available', trackId: trackId(22) });

      const report = await syncPlaylists(ctx.deps);

      expect(report.years[0]?.drift).toEqual([{ key: '2027-01-02', verdict: 'not-in-playlist' }]);
      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
      expect(ctx.spies.removeTracks).not.toHaveBeenCalled();
    });

    it('la muestra de deriva es acotada y rota con los días', async () => {
      const ten = Array.from({ length: 10 }, (_, i) =>
        day(`2027-01-${String(i + 1).padStart(2, '0')}`, i + 1),
      );
      const ctx = setup(ten, '2027-01-11T12:00:00Z');
      await syncPlaylists(ctx.deps);

      const checked = new Set<string>();
      for (const now of ['2027-01-11T13:00:00Z', '2027-01-12T13:00:00Z']) {
        ctx.resolver.calls.length = 0;
        await syncPlaylists({ ...ctx.deps, now: () => at(now) });
        expect(ctx.resolver.calls.length).toBe(DRIFT_CHECKS_PER_RUN);
        ctx.resolver.calls.forEach((key) => checked.add(key));
      }
      expect(checked.size).toBe(10);
    });

    it('una falla técnica en el control de deriva no afecta lo escrito y se informa', async () => {
      const ctx = setup(tracks.slice(0, 2), NOW);
      await syncPlaylists(ctx.deps);
      ctx.resolver.set('r1', { kind: 'error', error: 'timeout' });
      ctx.resolver.set('r2', { kind: 'error', error: 'timeout' });

      const report = await syncPlaylists({
        ...ctx.deps,
        tracks: new InMemoryTrackRepository(tracks),
      });

      expect(report.years[0]).toMatchObject({
        added: ['2027-01-03'],
        interrupted: { stage: 'drift', verdict: 'timeout' },
      });
      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
    });
  });

  describe('lease y escritura', () => {
    it('no escribe si el candado está por vencer y la siguiente ejecución relee', async () => {
      const ctx = setup(tracks, NOW);
      let offsetMs = 0;
      ctx.deps.now = () => new Date(at(NOW).getTime() + offsetMs);
      // La playlist se crea con el candado vigente; luego pasa el TTL antes del primer bloque.
      ctx.spies.listItems.mockImplementationOnce(() => {
        offsetMs = LOCK_TTL_MS;
        return Promise.resolve([]);
      });
      await expect(syncPlaylists(ctx.deps)).rejects.toBeInstanceOf(WriteBudgetExhaustedError);
      expect(ctx.spies.addTracks).toHaveBeenCalledTimes(1);
      expect(ctx.lists.get(PL)).toEqual([]);

      offsetMs = 0;
      const retry = await syncPlaylists(ctx.deps);
      expect(retry.skippedLocked).toEqual([]);
      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
    });

    it('si falla la escritura en Spotify no registra lo no escrito y el reintento completa', async () => {
      const ctx = setup(tracks, NOW);
      ctx.spies.addTracks.mockRejectedValueOnce(new Error('spotify down'));

      await expect(syncPlaylists(ctx.deps)).rejects.toThrow('spotify down');
      expect(await ctx.state.listSynced(2027)).toEqual([]);

      const retry = await syncPlaylists(ctx.deps);
      expect(retry.years[0]?.added).toHaveLength(3);
      expect(ctx.lists.get(PL)).toHaveLength(3);
    });

    it('una escritura parcial se completa en el reintento sin duplicar', async () => {
      const ctx = setup(tracks, NOW, fakePlaylists({ [PL]: [] }));
      ctx.spies.addTracks.mockImplementationOnce((_id: string, ids: readonly string[]) => {
        ctx.lists.set(PL, [...ids.slice(0, 1)]); // llegó una sola antes de fallar
        return Promise.reject(new Error('timeout'));
      });

      await expect(syncPlaylists(ctx.deps)).rejects.toThrow('timeout');
      const retry = await syncPlaylists(ctx.deps);

      expect(retry.years[0]).toMatchObject({ adopted: ['2027-01-01'] });
      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
    });

    it('nunca borra ni mueve canciones ajenas', async () => {
      const external = trackId(500);
      const ctx = setup(tracks, NOW, fakePlaylists({ [PL]: [trackId(1), external, trackId(3)] }));

      const report = await syncPlaylists(ctx.deps);

      expect(report.years[0]).toMatchObject({ added: ['2027-01-02'], playlistItems: 3 });
      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), external, trackId(3)]);
    });
  });

  describe('reconciliación tras una escritura ambigua', () => {
    const ambiguous = () => new AmbiguousSpotifyWriteError('add', new Error('timeout'));
    const afterLock = (ctx: ReturnType<typeof setup>) => ({
      ...ctx.deps,
      now: () => new Date(at(NOW).getTime() + LOCK_TTL_MS + 1),
    });

    it('si Spotify la aplicó, la siguiente corrida relee, resuelve y adopta sin reenviar', async () => {
      const playlists = fakePlaylists({ [PL]: [] });
      playlists.failOn(1, ambiguous()); // se aplica, pero la respuesta se pierde
      const ctx = setup(tracks, NOW, playlists);

      await expect(syncPlaylists(ctx.deps)).rejects.toBeInstanceOf(AmbiguousSpotifyWriteError);
      expect(await ctx.state.listSynced(2027)).toEqual([]);
      expect((await syncPlaylists(ctx.deps)).skippedLocked).toEqual([2027]);
      ctx.spies.addTracks.mockClear();
      ctx.resolver.calls.length = 0;

      const report = await syncPlaylists(afterLock(ctx));

      expect(ctx.resolver.calls).toEqual(['2027-01-01', '2027-01-02', '2027-01-03']);
      expect(report.years[0]).toMatchObject({
        adopted: ['2027-01-01', '2027-01-02', '2027-01-03'],
        added: [],
      });
      expect(ctx.spies.addTracks).not.toHaveBeenCalled();
      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
    });

    it('si no la aplicó, recién después de leer y resolver la vuelve a agregar', async () => {
      const ctx = setup(tracks, NOW, fakePlaylists({ [PL]: [] }));
      ctx.spies.addTracks.mockRejectedValueOnce(ambiguous()); // no se aplicó

      await expect(syncPlaylists(ctx.deps)).rejects.toBeInstanceOf(AmbiguousSpotifyWriteError);
      ctx.spies.listItems.mockClear();
      ctx.resolver.resolveEdition.mockClear();

      const report = await syncPlaylists(afterLock(ctx));

      expect(report.years[0]?.added).toEqual(['2027-01-01', '2027-01-02', '2027-01-03']);
      const [write] = ctx.spies.addTracks.mock.invocationCallOrder.slice(-1);
      expect(ctx.spies.listItems.mock.invocationCallOrder[0]).toBeLessThan(write!);
      expect(ctx.resolver.resolveEdition.mock.invocationCallOrder[0]).toBeLessThan(write!);
      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
    });
  });

  describe('concurrencia por playlist anual', () => {
    it('dos ejecuciones simultáneas no duplican canciones', async () => {
      const ctx = setup(tracks, NOW);
      const [a, b] = await Promise.all([syncPlaylists(ctx.deps), syncPlaylists(ctx.deps)]);

      expect(ctx.lists.get(PL)).toEqual([trackId(1), trackId(2), trackId(3)]);
      expect(ctx.spies.create).toHaveBeenCalledTimes(1);
      expect([a.skippedLocked, b.skippedLocked].flat()).toEqual([2027]);
    });

    it('si el candado está vigente no resuelve ni escribe y lo informa', async () => {
      const ctx = setup(tracks, NOW);
      await ctx.state.acquireLock(2027, 'otra-ejecucion', at(NOW).getTime(), LOCK_TTL_MS);

      const report = await syncPlaylists(ctx.deps);

      expect(report.skippedLocked).toEqual([2027]);
      expect(ctx.resolver.resolveEdition).not.toHaveBeenCalled();
      expect(ctx.spies.addTracks).not.toHaveBeenCalled();
    });

    it('un candado vencido (ejecución caída) se recupera solo', async () => {
      const ctx = setup(tracks, NOW);
      await ctx.state.acquireLock(2027, 'caida', at(NOW).getTime() - LOCK_TTL_MS - 1, LOCK_TTL_MS);

      const report = await syncPlaylists(ctx.deps);

      expect(report.skippedLocked).toEqual([]);
      expect(ctx.lists.get(PL)).toHaveLength(3);
    });

    it('libera el candado aunque falle la escritura, y no libera uno ajeno', async () => {
      const ctx = setup(tracks, NOW);
      ctx.spies.addTracks.mockRejectedValueOnce(new Error('spotify down'));
      await expect(syncPlaylists(ctx.deps)).rejects.toThrow('spotify down');
      expect(await syncPlaylists(ctx.deps)).toMatchObject({ skippedLocked: [] });

      await ctx.state.acquireLock(2027, 'otro', at(NOW).getTime(), LOCK_TTL_MS);
      await ctx.state.releaseLock(2027, 'distinto');
      expect(await ctx.state.acquireLock(2027, 'tercero', at(NOW).getTime(), LOCK_TTL_MS)).toBe(
        false,
      );
    });

    it('el dry-run no toma el candado', async () => {
      const ctx = setup(tracks, NOW);
      await ctx.state.acquireLock(2027, 'otro', at(NOW).getTime(), LOCK_TTL_MS);
      const report = await syncPlaylists(ctx.deps, { dryRun: true });
      expect(report.skippedLocked).toEqual([]);
      expect(report.years[0]?.added).toHaveLength(3);
    });
  });
});

describe('InMemoryPlaylistState', () => {
  it('un registro legado con datos de Spotify se reescribe limpio', async () => {
    const state = new InMemoryPlaylistState();
    const legacy = {
      date: '2027-01-01',
      syncedAt: 's',
      origin: 'added' as const,
      spotifyTrackId: trackId(1),
      leftovers: [{ spotifyTrackId: trackId(2) }],
    };
    await state.markSynced(2027, [legacy]);
    expect(await state.listSynced(2027)).toEqual([
      { date: '2027-01-01', syncedAt: 's', origin: 'added' },
    ]);
  });
});

/**
 * Elección por fecha con el motor de reglas existente sobre un ensayo de solo lectura. Las
 * candidatas vienen guionadas (lo que devolvería el modelo); el catálogo y la programación son
 * sintéticos. Cubre la reutilización de reglas (D-1, D-2, vetos, E-1, fijadas) y el soporte de
 * los casos J-1, J-3, J-5, J-6 y A-6.
 */
import { describe, expect, it, vi } from 'vitest';
import { createResolver } from '../../../src/catalog/resolve.ts';
import { selectDates } from '../../../src/curator/selection/select.ts';
import { seedEphemeris, verifiedEphemeris } from '../../support/ephemeris-editorial.ts';
import { work } from '../../support/editorial.ts';
import { clock, fakeSources, SONG } from '../../support/catalog-fakes.ts';
import { pick, selectionWorld } from './support.ts';

const D1 = '2027-02-01';
const D2 = '2027-02-06';
const D3 = '2027-03-03';

describe('selección por fecha', () => {
  it('sigue el orden del modelo y descarta con motivo lo que las reglas frenan (veto)', async () => {
    const w = selectionWorld([work(1), work(2)]);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'prueba' });
    const { deps } = w.rehearse();
    const [day] = await selectDates([{ date: D1, picks: [pick(1), pick(2)] }], deps);
    expect(day).toMatchObject({ status: 'selected', chosen: { workId: 'wrk_2' } });
    expect(day?.alternatives).toEqual([
      expect.objectContaining({ workId: 'wrk_1', reason: expect.stringMatching(/D-10/) }),
    ]);
  });

  it('D-2 y D-1 cuentan las elecciones previas de la misma corrida', async () => {
    const w = selectionWorld([
      work(1, { artistId: 'art_x' }),
      work(2, { artistId: 'art_x' }),
      work(3),
    ]);
    const { deps } = w.rehearse();
    const days = await selectDates(
      [
        { date: D2, picks: [pick(2, { artist: 'Artista art_x' }), pick(3)] },
        { date: D1, picks: [pick(1, { artist: 'Artista art_x' })] },
        { date: D3, picks: [pick(1, { artist: 'Artista art_x' }), pick(3)] },
      ],
      deps,
    );
    expect(days.map((d) => [d.date, d.chosen?.workId])).toEqual([
      [D1, 'wrk_1'],
      [D2, 'wrk_3'],
      [D3, undefined],
    ]);
    expect(days[1]?.alternatives[0]?.reason).toMatch(/D-2/);
    // wrk_3 ya está en D2: D-1 la frena en D3 y wrk_1 tampoco puede repetirse.
    expect(days[2]).toMatchObject({ status: 'blocked' });
  });

  it('el motor sobre la programación real: la fecha ocupada se evalúa como reemplazo', async () => {
    const w = selectionWorld([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    await w.service.assign(D1, await w.approved(1));
    const { deps } = w.rehearse();
    const [same, near] = await selectDates(
      [
        { date: D1, picks: [pick(2, { artist: 'Artista art_x' })] },
        { date: D2, picks: [pick(2, { artist: 'Artista art_x' })] },
      ],
      deps,
    );
    expect(same).toMatchObject({ status: 'selected', chosen: { workId: 'wrk_2' } });
    // En el plan del curador D1 ya tiene wrk_2: en D2 choca con su propia elección (D-1).
    expect(near).toMatchObject({ status: 'blocked' });
  });

  it('una edición rechazada no excluye al artista ni a la obra (J-5, J-6): solo el veto excluye', async () => {
    const w = selectionWorld([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    const { data } = await w.service.propose({ workId: 'wrk_1' });
    await w.service.reject(data.id, { reason: 'no me convence para esa fecha' });
    const { deps } = w.rehearse();
    const [a, b] = await selectDates(
      [
        { date: D1, picks: [pick(1, { artist: 'Artista art_x' })] },
        { date: D3, picks: [pick(2, { artist: 'Artista art_x' })] },
      ],
      deps,
    );
    expect(a?.chosen?.workId).toBe('wrk_1');
    expect(b?.chosen?.workId).toBe('wrk_2');
    expect(a?.chosen?.assessment.evaluation.blocking).toEqual([]);
  });

  it('una efeméride P1 verificada de la fecha pasa adelante y sostiene E-1', async () => {
    const DATE = '2027-05-21';
    const w = selectionWorld([
      work(1, { artistId: 'art_x' }),
      work(2, { artistId: 'art_x' }),
      work(3),
    ]);
    await w.service.assign('2027-05-11', await w.approved(1));
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    const { deps } = w.rehearse();
    const [day] = await selectDates(
      [
        {
          date: DATE,
          picks: [
            pick(3),
            pick(2, { artist: 'Artista art_x', ephemerisId: eph.id, exception: 'E-1' }),
          ],
        },
      ],
      deps,
    );
    expect(day?.chosen).toMatchObject({ workId: 'wrk_2', ephemerisId: eph.id, exception: 'E-1' });
    expect(day?.alternatives[0]).toMatchObject({
      workId: 'wrk_3',
      reason: expect.stringMatching(/efeméride/),
    });
  });

  it('una efeméride que no respalda no relaja nada y queda como aviso', async () => {
    const w = selectionWorld([work(1), work(2)]);
    const { deps } = w.rehearse();
    const [day] = await selectDates(
      [{ date: D1, picks: [pick(1, { ephemerisId: 'eph_AAAAAAAAAAAAAAAA', exception: 'E-1' })] }],
      deps,
    );
    expect(day?.chosen).toMatchObject({ workId: 'wrk_1' });
    expect(day?.chosen?.ephemerisId).toBeUndefined();
    expect(day?.chosen?.warnings.join()).toMatch(/efeméride sin respaldo/);
  });

  it('A-6: lo que el modelo no conoce bien va detrás y, si se elige, queda en revisión', async () => {
    const w = selectionWorld([work(1), work(2), work(3)]);
    const { deps } = w.rehearse();
    const [ordered, alone] = await selectDates(
      [
        { date: D1, picks: [pick(1, { knowsSong: false }), pick(2)] },
        {
          date: D3,
          picks: [pick(3, { knowsSong: false, uncertainty: ['no sé de qué disco es'] })],
        },
      ],
      deps,
    );
    expect(ordered?.chosen?.workId).toBe('wrk_2');
    expect(ordered?.alternatives[0]?.reason).toMatch(/no la conoce/);
    expect(alone).toMatchObject({ status: 'review', chosen: { workId: 'wrk_3' } });
    expect(alone?.chosen?.needsReview.join()).toMatch(/A-6/);
  });

  it('J-1: una justificación solo artística, sin señales de reconocimiento, es admisible', async () => {
    const bare = { ...work(1), recognition: {} };
    const w = selectionWorld([bare]);
    const { deps } = w.rehearse();
    const [day] = await selectDates(
      [
        {
          date: D1,
          picks: [pick(1, { artistic: 'Me gusta cómo la voz se quiebra en el puente.' })],
        },
      ],
      deps,
    );
    expect(day?.status).toBe('selected');
    expect(day?.chosen?.rationale).toMatchObject({
      artistic: 'Me gusta cómo la voz se quiebra en el puente.',
      recognition: { level: 'sin-dato', signals: [] },
      exploration: false,
    });
  });

  it('J-3: el orden del modelo manda; las escuchas absolutas no reordenan', async () => {
    const s = <T>(value: T) => ({
      value,
      source: 'listenbrainz' as const,
      retrievedAt: '2026-12-01T00:00:00.000Z',
      confidence: 'high' as const,
    });
    const regional = { ...work(1), recognition: { listens: s(900), artistRank: s(3) } };
    const global = { ...work(2), recognition: { listens: s(90_000_000), artistRank: s(1) } };
    const w = selectionWorld([regional, global]);
    const { deps } = w.rehearse();
    const [day] = await selectDates([{ date: D1, picks: [pick(1), pick(2)] }], deps);
    expect(day?.chosen?.workId).toBe('wrk_1');
    expect(day?.chosen?.rationale.recognition.signals).toEqual([
      expect.objectContaining({ signal: 'weightInArtist', source: 'listenbrainz' }),
    ]);
    expect(day?.alternatives[0]?.reason).toBe('el modelo la ubicó después');
  });

  it('las preferencias (F-1) solo bajan el orden y dejan aviso; nunca bloquean', async () => {
    const w = selectionWorld([
      work(1, { artistId: 'art_x', album: 'Mismo disco' }),
      work(2, { artistId: 'art_x', album: 'Mismo disco' }),
      work(3),
    ]);
    const { deps } = w.rehearse();
    const later = '2027-03-01';
    const [, demoted] = await selectDates(
      [
        { date: D1, picks: [pick(1, { artist: 'Artista art_x' })] },
        { date: later, picks: [pick(2, { artist: 'Artista art_x' }), pick(3)] },
      ],
      deps,
    );
    expect(demoted?.chosen?.workId).toBe('wrk_3');
    expect(demoted?.alternatives[0]?.reason).toMatch(/preferencias: F-1/);
    const only = await selectDates(
      [
        { date: D1, picks: [pick(1, { artist: 'Artista art_x' })] },
        { date: later, picks: [pick(2, { artist: 'Artista art_x' })] },
      ],
      w.rehearse().deps,
    );
    expect(only[1]).toMatchObject({ status: 'selected', chosen: { workId: 'wrk_2' } });
    expect(only[1]?.chosen?.warnings.join()).toMatch(/F-1/);
  });

  it('una fecha fijada se propone solo como comparación y queda en revisión (D-4)', async () => {
    const w = selectionWorld([work(1), work(2)]);
    await w.service.assign(D1, await w.approved(1));
    await w.service.setPinned(D1, true);
    const { deps } = w.rehearse();
    const [day] = await selectDates([{ date: D1, picks: [pick(2)] }], deps);
    expect(day).toMatchObject({ status: 'review', chosen: { workId: 'wrk_2' } });
    expect(day?.chosen?.dateReview).toMatch(/D-4/);
  });

  it('sin identidad: sin resolvedor la candidata se descarta, nunca se completa por suposición', async () => {
    const w = selectionWorld([work(1)]);
    const { deps } = w.rehearse();
    const [day] = await selectDates(
      [{ date: D1, picks: [pick(9, { title: 'Faro Azul', artist: 'Los Inventados' })] }],
      deps,
    );
    expect(day).toMatchObject({ status: 'empty' });
    expect(day?.alternatives[0]?.reason).toMatch(/sin identidad/);
  });

  it('con resolvedor la obra se resuelve en el ensayo y el catálogo real no cambia (S-4)', async () => {
    const w = selectionWorld([work(1)]);
    const commit = vi.spyOn(w.catalog, 'commit');
    const transact = vi.spyOn(w.store, 'transact');
    const { deps, rehearsal } = w.rehearse();
    const [day] = await selectDates(
      [{ date: D1, picks: [pick(9, { title: 'Faro Azul', artist: 'Los Inventados' })] }],
      { ...deps, resolve: createResolver(fakeSources([SONG]), clock) },
    );
    expect(day).toMatchObject({
      status: 'review',
      chosen: { title: 'Faro Azul', resolution: 'resolved' },
    });
    expect(day?.chosen?.needsReview.join()).toMatch(/falta darla de alta/);
    expect(rehearsal.catalog.staged(day?.chosen?.workId ?? '')).toBeDefined();
    expect(await w.catalog.getWork(day?.chosen?.workId ?? '')).toBeNull();
    expect(commit).not.toHaveBeenCalled();
    expect(transact).not.toHaveBeenCalled();
  });

  it('un id del catálogo con otro título no se acepta a ciegas', async () => {
    const w = selectionWorld([work(1), work(2)]);
    const { deps } = w.rehearse();
    const [day] = await selectDates([{ date: D1, picks: [pick(2, { workId: 'wrk_1' })] }], deps);
    expect(day?.chosen?.workId).toBe('wrk_2');
  });
});

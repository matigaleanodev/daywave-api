import { describe, expect, it, vi } from 'vitest';
import {
  CATALOG_WINDOW_DAYS,
  getCatalogStatus,
  getCatalogWindow,
} from '../../src/tracks/catalog.ts';
import { InMemoryTrackRepository } from '../../src/tracks/in-memory-repository.ts';
import type { DailyTrack } from '../../src/tracks/types.ts';
import { preparedTrack } from '../support/music.ts';

const PRE_LAUNCH = new Date('2026-11-21T13:00:00Z');

function stored(date: string, n: number): DailyTrack {
  return preparedTrack(date, n);
}

describe('getCatalogWindow', () => {
  it('antes del lanzamiento cubre del 1 al 30 de enero de 2027', () => {
    const window = getCatalogWindow(PRE_LAUNCH);
    expect(window).toHaveLength(CATALOG_WINDOW_DAYS);
    expect(window[0]).toBe('2027-01-01');
    expect(window.at(-1)).toBe('2027-01-30');
  });

  it('es una ventana móvil que arranca en la fecha UTC de ayer una vez lanzado', () => {
    const window = getCatalogWindow(new Date('2027-02-10T08:00:00Z'));
    expect(window[0]).toBe('2027-02-09');
    expect(window.at(-1)).toBe('2027-03-10');
  });

  it('el día del lanzamiento no incluye fechas previas al 2027-01-01', () => {
    expect(getCatalogWindow(new Date('2027-01-01T00:00:00Z'))[0]).toBe('2027-01-01');
  });

  it('cubre a la zona más adelantada (UTC+14) y a la más atrasada (UTC-12)', () => {
    const now = new Date('2027-05-20T23:59:59Z');
    const window = getCatalogWindow(now);
    expect(window).toContain('2027-05-19'); // todavía "hoy" en UTC-12
    expect(window).toContain('2027-05-21'); // ya "hoy" en UTC+14
    // Margen de reserva sobre la zona líder: al menos 27 días.
    expect(
      window.indexOf(window.at(-1) as string) - window.indexOf('2027-05-21'),
    ).toBeGreaterThanOrEqual(27);
  });

  it('acepta un tamaño de ventana distinto', () => {
    expect(getCatalogWindow(PRE_LAUNCH, 7)).toHaveLength(7);
  });
});

describe('getCatalogStatus', () => {
  it('informa fechas preparadas y faltantes', async () => {
    const repository = new InMemoryTrackRepository([
      stored('2027-01-01', 1),
      stored('2027-01-03', 2),
    ]);
    const status = await getCatalogStatus(repository, getCatalogWindow(PRE_LAUNCH, 5));
    expect(status).toEqual({
      from: '2027-01-01',
      to: '2027-01-05',
      prepared: ['2027-01-01', '2027-01-03'],
      incomplete: [],
      missing: ['2027-01-02', '2027-01-04', '2027-01-05'],
      xPostIssues: [
        { date: '2027-01-01', reason: 'MISSING_ENGLISH_NOTE' },
        { date: '2027-01-03', reason: 'MISSING_ENGLISH_NOTE' },
      ],
    });
  });

  it('advierte sobre las notas de X sin cambiar la preparación del sitio', async () => {
    const repository = new InMemoryTrackRepository([
      stored('2027-01-01', 1),
      { ...stored('2027-01-02', 2), album: 'Distinct album', descriptionEn: 'a'.repeat(280) },
    ]);
    const status = await getCatalogStatus(repository, getCatalogWindow(PRE_LAUNCH, 2));
    expect(status.prepared).toHaveLength(2);
    expect(status.xPostIssues).toEqual([
      { date: '2027-01-01', reason: 'MISSING_ENGLISH_NOTE' },
      { date: '2027-01-02', reason: 'TOO_LONG', weight: expect.any(Number) },
    ]);
  });

  it('un catálogo vacío tiene las 30 fechas faltantes', async () => {
    const status = await getCatalogStatus(
      new InMemoryTrackRepository(),
      getCatalogWindow(PRE_LAUNCH),
    );
    expect(status.prepared).toEqual([]);
    expect(status.missing).toHaveLength(30);
  });

  it('solo usa lecturas por fecha (GetItem, sin Query)', async () => {
    const getByDate = vi.fn(() => Promise.resolve(null));
    await getCatalogStatus({ getByDate }, ['2027-01-01', '2027-01-02']);
    expect(getByDate).toHaveBeenCalledTimes(2);
  });
});

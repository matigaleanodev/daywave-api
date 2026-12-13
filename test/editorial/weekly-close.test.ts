import { describe, expect, it } from 'vitest';
import { InMemoryEditorialStore } from '../../src/editorial/store.ts';
import {
  closeRecordKey,
  createProtectionReader,
  DEFAULT_CLOSE_CONFIG,
  dateProtection,
  lastScheduledClose,
  parseCloseConfig,
  protectedThrough,
  protectionStatus,
  readCloseConfig,
  recordClose,
  setCloseConfig,
  zonedTimeToUtc,
} from '../../src/editorial/weekly-close.ts';

const at = (iso: string) => new Date(iso);
// Buenos Aires es UTC-3 todo el año: sábado 20:00 local = sábado 23:00 UTC.
const SAT_26_CLOSE = '2026-12-26T23:00:00.000Z';

describe('horario del cierre semanal', () => {
  it('por defecto: sábado 20:00 de Buenos Aires', () => {
    expect(DEFAULT_CLOSE_CONFIG).toEqual({
      weekday: 6,
      time: '20:00',
      timeZone: 'America/Argentina/Buenos_Aires',
    });
  });

  it('convierte una hora local a UTC, también con horario de verano', () => {
    expect(
      zonedTimeToUtc('2026-12-26', '20:00', 'America/Argentina/Buenos_Aires').toISOString(),
    ).toBe(SAT_26_CLOSE);
    expect(zonedTimeToUtc('2027-07-03', '20:00', 'Europe/Madrid').toISOString()).toBe(
      '2027-07-03T18:00:00.000Z',
    );
    expect(zonedTimeToUtc('2027-01-02', '20:00', 'Europe/Madrid').toISOString()).toBe(
      '2027-01-02T19:00:00.000Z',
    );
  });

  it('P-05: el cierre del sábado protege del lunes al domingo siguientes (cruza el año)', () => {
    const close = lastScheduledClose(at(SAT_26_CLOSE), DEFAULT_CLOSE_CONFIG);
    expect(close.at.toISOString()).toBe(SAT_26_CLOSE);
    expect(close.week).toEqual({ from: '2026-12-28', to: '2027-01-03' });
  });

  it('un minuto antes del cierre rige el de la semana anterior', () => {
    const close = lastScheduledClose(at('2026-12-26T22:59:00Z'), DEFAULT_CLOSE_CONFIG);
    expect(close.week).toEqual({ from: '2026-12-21', to: '2026-12-27' });
  });

  it('P-06: el lunes por la mañana la protección no suma un octavo día', () => {
    const sunday = protectedThrough(at('2026-12-27T15:00:00Z'), DEFAULT_CLOSE_CONFIG);
    const monday = protectedThrough(at('2026-12-28T12:00:00Z'), DEFAULT_CLOSE_CONFIG);
    const friday = protectedThrough(at('2027-01-01T12:00:00Z'), DEFAULT_CLOSE_CONFIG);
    expect([sunday, monday, friday]).toEqual(['2027-01-03', '2027-01-03', '2027-01-03']);
    expect(protectedThrough(at('2027-01-02T23:00:00Z'), DEFAULT_CLOSE_CONFIG)).toBe('2027-01-10');
  });

  it('cambia de mes y de año sin saltos', () => {
    expect(lastScheduledClose(at('2027-01-30T23:30:00Z'), DEFAULT_CLOSE_CONFIG).week).toEqual({
      from: '2027-02-01',
      to: '2027-02-07',
    });
    expect(lastScheduledClose(at('2027-12-26T00:00:00Z'), DEFAULT_CLOSE_CONFIG).week).toEqual({
      from: '2027-12-27',
      to: '2028-01-02',
    });
  });

  it('P-16: otro día y hora configurados rigen enseguida', () => {
    const sunday = { weekday: 0, time: '09:30', timeZone: 'America/Argentina/Buenos_Aires' };
    const close = lastScheduledClose(at('2027-01-03T12:31:00Z'), sunday);
    expect(close.at.toISOString()).toBe('2027-01-03T12:30:00.000Z');
    expect(close.week).toEqual({ from: '2027-01-04', to: '2027-01-10' });
  });

  it('un cierre registrado nunca se retrae aunque el horario cambie', () => {
    const later = { weekday: 0, time: '20:00', timeZone: 'America/Argentina/Buenos_Aires' };
    // Sábado 21:00: con el horario nuevo el último cierre sería el domingo anterior.
    const now = at('2027-01-03T00:00:00Z');
    expect(protectedThrough(now, later)).toBe('2027-01-03');
    expect(protectedThrough(now, later, ['2027-01-04'])).toBe('2027-01-10');
  });

  it('valida la configuración', () => {
    expect(parseCloseConfig(undefined)).toEqual(DEFAULT_CLOSE_CONFIG);
    expect(parseCloseConfig({ weekday: 5, time: '18:15', timeZone: 'UTC' })).toEqual({
      weekday: 5,
      time: '18:15',
      timeZone: 'UTC',
    });
    expect(() => parseCloseConfig({ weekday: 7, time: '20:00', timeZone: 'UTC' })).toThrow(/día/);
    expect(() => parseCloseConfig({ weekday: 6, time: '24:00', timeZone: 'UTC' })).toThrow(/hora/);
    expect(() => parseCloseConfig({ weekday: 6, time: '20:00', timeZone: 'Mars/Base' })).toThrow(
      /zona/,
    );
  });

  it('rechaza un cierre que llega cuando el lunes ya empezó a verse', () => {
    // Domingo 08:00 en Buenos Aires = 11:00 UTC: el lunes ya se ve en UTC+14 desde las 10:00.
    expect(() =>
      parseCloseConfig({ weekday: 0, time: '08:00', timeZone: 'America/Argentina/Buenos_Aires' }),
    ).toThrow(/antes/);
    // Sábado tarde en UTC-12 también es domingo por la mañana en UTC.
    expect(() => parseCloseConfig({ weekday: 6, time: '23:00', timeZone: 'Etc/GMT+12' })).toThrow(
      /antes/,
    );
    expect(
      parseCloseConfig({ weekday: 0, time: '05:00', timeZone: 'America/Argentina/Buenos_Aires' }),
    ).toMatchObject({ weekday: 0 });
  });

  it('en un salto de horario de verano toma el instante posterior, nunca el día anterior', () => {
    // 02:30 no existe el 14/3/2027 en Nueva York: pasa a 03:30 EDT.
    expect(zonedTimeToUtc('2027-03-14', '02:30', 'America/New_York').toISOString()).toBe(
      '2027-03-14T07:30:00.000Z',
    );
    // 00:00 no existe el 5/9/2027 en Santiago: pasa a 01:00 del mismo domingo.
    expect(zonedTimeToUtc('2027-09-05', '00:00', 'America/Santiago').toISOString()).toBe(
      '2027-09-05T04:00:00.000Z',
    );
    // 01:30 se repite el 7/11/2027 en Nueva York: toma la primera (EDT).
    expect(zonedTimeToUtc('2027-11-07', '01:30', 'America/New_York').toISOString()).toBe(
      '2027-11-07T05:30:00.000Z',
    );
  });
});

describe('protección derivada y registro CLOSE', () => {
  it('clasifica cada fecha: visible, protegida o provisional', () => {
    const now = at('2026-12-28T12:00:00Z');
    const through = '2027-01-03';
    expect(dateProtection('2026-12-29', through, now, '2026-12-01')).toBe('visible');
    expect(dateProtection('2027-01-03', through, now, '2026-12-01')).toBe('protected');
    expect(dateProtection('2027-01-04', through, now, '2026-12-01')).toBe('provisional');
  });

  it('lee y cambia la configuración guardada en CONFIG sin pisar otros campos', async () => {
    const store = new InMemoryEditorialStore([
      { pk: 'CONFIG', date: 'editorial', version: 3, data: { autonomy: 'off' } },
    ]);
    expect(await readCloseConfig(store)).toEqual(DEFAULT_CLOSE_CONFIG);
    await setCloseConfig(store, { weekday: 5, time: '19:00', timeZone: 'UTC' }, at(SAT_26_CLOSE));
    expect((await store.get('CONFIG', 'editorial'))?.data).toEqual({
      autonomy: 'off',
      close: { weekday: 5, time: '19:00', timeZone: 'UTC' },
    });
    expect(await readCloseConfig(store)).toEqual({ weekday: 5, time: '19:00', timeZone: 'UTC' });
    const events = await store.list('EVENT#2026');
    expect(events.map((e) => (e.data as { action: string }).action)).toEqual(['close-configured']);
  });

  it('conserva el cierre efectivo aunque el tick no llegó a registrarlo', async () => {
    const store = new InMemoryEditorialStore();
    const now = at('2027-01-03T00:00:00Z');
    expect((await protectionStatus({ store, now })).protectedThrough).toBe('2027-01-10');
    await setCloseConfig(store, { weekday: 0, time: '05:00' }, now);
    expect((await protectionStatus({ store, now })).protectedThrough).toBe('2027-01-10');
  });

  it('relee el reloj si el cierre vence mientras se prepara el nuevo horario', async () => {
    const store = new InMemoryEditorialStore();
    const clocks = [at('2027-01-02T22:59:59Z'), at('2027-01-02T23:00:00Z')];
    await setCloseConfig(store, { weekday: 0, time: '05:00' }, () => clocks.shift()!);
    expect(
      (await protectionStatus({ store, now: at('2027-01-02T23:00:00Z') })).protectedThrough,
    ).toBe('2027-01-10');
  });

  it('registra cada cierre una sola vez, también con dos corridas a la vez', async () => {
    const store = new InMemoryEditorialStore();
    const close = lastScheduledClose(at(SAT_26_CLOSE), DEFAULT_CLOSE_CONFIG);
    const results = await Promise.all([
      recordClose(store, close, { ok: 7 }, at(SAT_26_CLOSE)),
      recordClose(store, close, { ok: 7 }, at(SAT_26_CLOSE)),
    ]);
    expect(results.sort()).toEqual(['already', 'recorded']);
    expect(await store.list('JOB')).toHaveLength(1);
    expect(closeRecordKey(close.week)).toBe('CLOSE#2026-12-28');
    expect(await recordClose(store, close, { ok: 7 }, at(SAT_26_CLOSE))).toBe('already');
  });

  it('protectionStatus combina reloj, configuración y registros', async () => {
    const store = new InMemoryEditorialStore();
    const now = at('2026-12-27T03:00:00Z');
    const before = await protectionStatus({ store, now });
    expect(before).toMatchObject({
      protectedThrough: '2027-01-03',
      lastClose: { week: { from: '2026-12-28', to: '2027-01-03' }, recorded: false },
    });
    await recordClose(store, lastScheduledClose(now, DEFAULT_CLOSE_CONFIG), {}, now);
    expect((await protectionStatus({ store, now })).lastClose.recorded).toBe(true);
  });
});

describe('lector de protección para X y el calendario', () => {
  it('lee el último cierre y clasifica cada fecha con la misma regla', async () => {
    const store = new InMemoryEditorialStore();
    const now = new Date('2027-02-06T23:30:00Z');
    const view = await createProtectionReader({ store, now: () => now })();
    expect(view.protectedThrough).toBe('2027-02-14');
    expect(view.of('2027-02-07')).toBe('visible');
    expect(view.of('2027-02-14')).toBe('protected');
    expect(view.of('2027-02-15')).toBe('provisional');
  });
});

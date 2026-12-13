/**
 * Reservas de fecha por efemérides (sesión 08, política 1.2 §5 y ciclo de programación). Una
 * reserva vive en DAY, no es una canción aprobada y no proyecta nada público.
 */
import { describe, expect, it } from 'vitest';
import { EditorialConflictError, type EditorialStore } from '../../src/editorial/store.ts';
import type { EditorialError } from '../../src/editorial/service.ts';
import type { Day } from '../../src/editorial/types.ts';
import { seedEphemeris, verifiedEphemeris } from '../support/ephemeris-editorial.ts';
import { work, world } from '../support/editorial.ts';

const DATE = '2027-05-21';

const code = (expected: string) =>
  expect.objectContaining({ code: expected }) as unknown as EditorialError;

const dayOf = async (store: EditorialStore, date = DATE) =>
  (await store.get('DAY', date))?.data as Day | undefined;

describe('reservas de fecha por efemérides', () => {
  it('una P1 verificada reserva una fecha libre sin proyección pública ni reclamos', async () => {
    const w = world([work(2)]);
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    const result = await w.service.reserveDate(DATE, eph.id, {}, { reason: '30 años' });
    expect(result.data).toMatchObject({ date: DATE, reservedFor: [eph.id] });
    expect(result.data.entryId).toBeUndefined();
    expect(result.data.reservation).toMatchObject({ actor: 'mati' });
    expect(await w.store.list('TRACK')).toEqual([]);
    expect(await w.store.list('CLAIM')).toEqual([]);
    expect(await w.store.list('BANK')).toEqual([]);
    expect(await w.store.list('ENTRY')).toEqual([]);
    expect(
      (await w.publicGet(`/api/tracks/${DATE}`, new Date('2027-05-22T00:00:00Z'))).status,
    ).toBe(404);
    expect(await w.service.history({ date: DATE })).toEqual([
      expect.objectContaining({ action: 'reserved', ephemerisId: eph.id }),
    ]);
    const [calendar] = await w.service.calendar(DATE, DATE);
    expect(calendar).toMatchObject({ reservedFor: [eph.id], projected: false });
  });

  it('sin fuente verificable queda pendiente y no reserva (S-3); tampoco una P2', async () => {
    const w = world([work(2)]);
    const pending = await seedEphemeris(
      w.store,
      verifiedEphemeris(2, { status: 'pending', identity: 'work|wrk_2|p' }),
    );
    const p2 = await seedEphemeris(
      w.store,
      verifiedEphemeris(2, {
        identity: 'work|wrk_2|p2',
        priorities: { '2027': { level: 'P2', basis: 'mati', rule: 'mati' } },
      }),
    );
    for (const id of [pending.id, p2.id]) {
      await expect(w.service.reserveDate(DATE, id)).rejects.toEqual(code('RULE_VIOLATION'));
    }
    await expect(w.service.reserveDate(DATE, 'eph_AAAAAAAAAAAAAAAA')).rejects.toEqual(
      code('NOT_FOUND'),
    );
    await expect(
      w.service.reserveDate('2027-05-22', (await seedEphemeris(w.store, verifiedEphemeris(2))).id),
    ).rejects.toEqual(code('RULE_VIOLATION'));
    expect(await dayOf(w.store)).toBeUndefined();
  });

  it('varias efemérides en una fecha comparten la reserva; repetir no duplica', async () => {
    const w = world([work(2), work(3)]);
    const a = await seedEphemeris(w.store, verifiedEphemeris(2));
    const b = await seedEphemeris(w.store, verifiedEphemeris(3));
    await w.service.reserveDate(DATE, a.id);
    await w.service.reserveDate(DATE, b.id);
    const again = await w.service.reserveDate(DATE, a.id);
    expect(again.data.reservedFor).toEqual([a.id, b.id].sort());
    expect(
      (await w.service.history({ date: DATE })).filter((e) => e.action === 'reserved'),
    ).toHaveLength(2);
  });

  it('no desplaza una canción aprobada, una fijada, una fecha protegida ni una visible', async () => {
    const w = world([work(1), work(2)]);
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    const id = await w.approved(1);
    await w.service.assign(DATE, id);
    await expect(w.service.reserveDate(DATE, eph.id)).rejects.toEqual(code('DATE_TAKEN'));
    await w.service.setPinned(DATE, true);
    await expect(w.service.reserveDate(DATE, eph.id)).rejects.toEqual(code('PINNED'));
    expect((await dayOf(w.store))?.entryId).toBe(id);

    const other = world([work(2)]);
    const eph2 = await seedEphemeris(other.store, verifiedEphemeris(2));
    other.clock.now = new Date('2027-05-15T23:30:00Z');
    await expect(other.service.reserveDate(DATE, eph2.id)).rejects.toEqual(code('PROTECTED'));
    other.clock.now = new Date('2027-05-20T12:00:00Z');
    await expect(other.service.reserveDate(DATE, eph2.id)).rejects.toEqual(code('ALREADY_VISIBLE'));
    expect(await dayOf(other.store)).toBeUndefined();
  });

  it('liberar quita una efeméride o la reserva entera, con su rastro', async () => {
    const w = world([work(2), work(3)]);
    const a = await seedEphemeris(w.store, verifiedEphemeris(2));
    const b = await seedEphemeris(w.store, verifiedEphemeris(3));
    await w.service.reserveDate(DATE, a.id);
    await w.service.reserveDate(DATE, b.id);
    const partial = await w.service.releaseReservation(DATE, { expectedEphemerisId: a.id });
    expect(partial.data.reservedFor).toEqual([b.id]);
    await expect(w.service.releaseReservation(DATE, { expectedEphemerisId: a.id })).rejects.toEqual(
      code('VERSION_CONFLICT'),
    );
    const all = await w.service.releaseReservation(DATE);
    expect(all.data.reservedFor).toBeUndefined();
    expect(all.data.reservation).toBeUndefined();
    await expect(w.service.releaseReservation(DATE)).rejects.toEqual(code('NOT_FOUND'));
    expect(
      (await w.service.history({ date: DATE })).filter((e) => e.action === 'reservation-released'),
    ).toHaveLength(2);
  });

  it('asignar con la efeméride de la reserva la usa; sin ella, la libera', async () => {
    const w = world([work(2), work(3)]);
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    await w.service.reserveDate(DATE, eph.id);
    const used = await w.service.assign(DATE, await w.approved(2), { ephemerisId: eph.id });
    expect(used.data).toMatchObject({ ephemerisId: eph.id });
    expect(used.data.reservedFor).toBeUndefined();
    expect(used.warnings).toEqual([]);
    expect(
      (await w.service.history({ date: DATE })).some((e) => e.action === 'reservation-released'),
    ).toBe(false);

    const other = '2028-05-21';
    const p1in2028 = await seedEphemeris(
      w.store,
      verifiedEphemeris(3, {
        priorities: { '2028': { level: 'P1', basis: 'mati', rule: 'mati' } },
      }),
    );
    await w.service.reserveDate(other, p1in2028.id);
    const replaced = await w.service.assign(other, await w.approved(3));
    expect(replaced.data.reservedFor).toBeUndefined();
    expect(replaced.warnings).toEqual([expect.stringContaining('Se liberó la reserva')]);
    expect(await w.service.history({ date: other })).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: 'reservation-released' })]),
    );
  });

  it('una asignación simultánea gana: la reserva se reintenta y encuentra la fecha ocupada', async () => {
    const w = world([work(1), work(2)]);
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    const id = await w.approved(1);
    const store = w.store as EditorialStore;
    const transact = store.transact.bind(store);
    let raced = false;
    store.transact = async (writes) => {
      const reserving = writes.some(
        (x) => x.type === 'put' && x.item.pk === 'DAY' && 'reservedFor' in (x.item.data as Day),
      );
      if (reserving && !raced) {
        raced = true;
        await w.service.assign(DATE, id);
      }
      return transact(writes);
    };
    await expect(w.service.reserveDate(DATE, eph.id)).rejects.toEqual(code('DATE_TAKEN'));
    expect((await dayOf(w.store))?.entryId).toBe(id);
    expect((await dayOf(w.store))?.reservedFor).toBeUndefined();
  });

  it('si el cierre semanal llega durante la reserva, se reintenta y la rechaza', async () => {
    const w = world([work(2)]);
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    w.clock.now = new Date('2027-05-15T22:59:00Z');
    const store = w.store as EditorialStore;
    const transact = store.transact.bind(store);
    let closed = false;
    store.transact = async (writes) => {
      if (!closed) {
        closed = true;
        w.clock.now = new Date('2027-05-15T23:01:00Z');
        throw new EditorialConflictError('cierre simultáneo');
      }
      return transact(writes);
    };
    await expect(w.service.reserveDate(DATE, eph.id)).rejects.toEqual(code('PROTECTED'));
    expect(await dayOf(w.store)).toBeUndefined();
  });

  it('una fecha fijada sin canción (aplazada) tampoco se reserva', async () => {
    const w = world([work(1), work(2)]);
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    await w.service.assign(DATE, await w.approved(1));
    await w.service.setPinned(DATE, true);
    await w.service.postpone(DATE, { override: true }, { reason: 'la muevo' });
    expect(await dayOf(w.store)).toMatchObject({ pinned: true });
    expect((await dayOf(w.store))?.entryId).toBeUndefined();
    await expect(w.service.reserveDate(DATE, eph.id)).rejects.toEqual(code('PINNED'));
    expect((await dayOf(w.store))?.reservedFor).toBeUndefined();
  });

  it('asignar con una de las efemérides reservadas deja rastro de las otras que se liberan', async () => {
    const w = world([work(2), work(3)]);
    const a = await seedEphemeris(w.store, verifiedEphemeris(2));
    const b = await seedEphemeris(w.store, verifiedEphemeris(3));
    await w.service.reserveDate(DATE, a.id);
    await w.service.reserveDate(DATE, b.id);
    const used = await w.service.assign(DATE, await w.approved(2), { ephemerisId: a.id });
    expect(used.data.reservedFor).toBeUndefined();
    expect(used.warnings).toEqual([expect.stringContaining(b.id)]);
    expect(used.warnings.join(' ')).not.toContain(a.id);
    const released = (await w.service.history({ date: DATE })).filter(
      (e) => e.action === 'reservation-released',
    );
    expect(released).toEqual([
      expect.objectContaining({
        ephemerisId: b.id,
        after: expect.objectContaining({ cause: 'assigned', released: [b.id] }),
      }),
    ]);
  });

  it('una liberación por invalidez no procede si la efeméride vuelve a valer para la fecha', async () => {
    const w = world([work(2)]);
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    await w.service.reserveDate(DATE, eph.id);
    const late = { expectedEphemerisId: eph.id, cause: 'invalidated' };
    const system = { actor: 'system' as const, reason: 'la efeméride quedó rejected' };
    await expect(w.service.releaseReservation(DATE, late, system)).rejects.toEqual(
      code('VERSION_CONFLICT'),
    );
    expect((await dayOf(w.store))?.reservedFor).toEqual([eph.id]);
    // Sin `cause: invalidated` (Mati libera a mano) no se mira la efeméride.
    await seedEphemeris(w.store, { ...eph, status: 'rejected', statusBasis: 'mati' });
    const done = await w.service.releaseReservation(DATE, late, system);
    expect(done.data.reservedFor).toBeUndefined();
  });

  it('lista las reservas del tramo con el estado de sus efemérides', async () => {
    const w = world([work(2)]);
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    await w.service.reserveDate(DATE, eph.id);
    await seedEphemeris(w.store, { ...eph, status: 'pending' });
    expect(await w.service.listReservations({ from: '2027-05-01', to: '2027-05-31' })).toEqual([
      expect.objectContaining({
        date: DATE,
        reservedFor: [eph.id],
        ephemerides: [
          expect.objectContaining({ id: eph.id, status: 'pending', problems: ['not-verified'] }),
        ],
      }),
    ]);
    await expect(
      w.service.listReservations({ from: '2027-01-01', to: '2027-12-31' }),
    ).rejects.toEqual(code('INVALID'));
  });
});

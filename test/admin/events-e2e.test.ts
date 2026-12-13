import { describe, expect, it } from 'vitest';
import { createAdminEphemerides } from '../../src/admin/ephemeris-admin.ts';
import type { EphemerisRecheck } from '../../src/editorial/ephemeris-steps.ts';
import { collectionKey } from '../../src/ephemeris/collect/collector.ts';
import type { Ephemeris } from '../../src/ephemeris/model.ts';
import { artist, world } from '../support/editorial.ts';
import { adminClient } from './support.ts';

const NOW = new Date('2026-12-13T15:00:00Z');
const ARTIST = 'art_aaaaaaaaaaaa';

/** Fecha argentina sintética con fuente oficial: la política alcanza para verificarla a mano. */
const ROCK_DAY = {
  requestId: 'e2e-eph-0001',
  reason: 'Fecha del calendario editorial',
  kind: 'argentine-date',
  label: 'Día sintético del rock',
  slug: 'dia-sintetico-del-rock',
  month: 5,
  day: 22,
  precision: 'day',
  recurrence: 'annual',
  priority: { level: 'P1', year: 2027 },
  sources: [
    { provider: 'official', reference: 'https://example.org/ley', publisher: 'example.org' },
  ],
};

function setup(recheck?: EphemerisRecheck) {
  const w = world([], [artist(ARTIST)], NOW);
  const checks: string[] = [];
  const ephemerides = createAdminEphemerides({
    store: w.store,
    catalog: w.catalog,
    service: w.service,
    now: () => NOW,
    recheck: async (eph, options) => {
      checks.push(eph.id);
      return recheck ? recheck(eph, options) : { outcome: 'unavailable' };
    },
  });
  return { ...w, checks, ...adminClient({ service: w.service, ephemerides }) };
}

async function registered(call: ReturnType<typeof setup>['call'], body = ROCK_DAY) {
  const response = await call('POST', '/api/admin/events', { body });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data as Ephemeris;
}

describe('API admin de efemérides con los casos de uso reales', () => {
  it('registra a mano con procedencia, idempotencia y la misma forma que la recopilación', async () => {
    const { call } = setup();
    const dry = await call('POST', '/api/admin/events', { body: { ...ROCK_DAY, dryRun: true } });
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({ dryRun: true, eventId: null });
    expect((await call('GET', '/api/admin/events')).body.data).toEqual([]);

    const eph = await registered(call);
    expect(eph).toMatchObject({
      kind: 'argentine-date',
      origin: 'manual',
      status: 'pending',
      revision: 1,
      month: 5,
      day: 22,
      priorities: { '2027': { level: 'P1', basis: 'mati' } },
    });
    expect(eph.sources[0]).toMatchObject({
      provider: 'official',
      value: { month: 5, day: 22, precision: 'day' },
      retrievedAt: '2026-12-13T00:00:00.000Z',
    });

    const replay = await call('POST', '/api/admin/events', { body: ROCK_DAY });
    expect(replay.status).toBe(201);
    expect(replay.body).toMatchObject({ replayed: true, data: { id: eph.id } });

    const again = await call('POST', '/api/admin/events', {
      body: { ...ROCK_DAY, requestId: 'e2e-eph-0002' },
    });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_EXISTS');

    const detail = await call('GET', `/api/admin/events/${eph.id}`);
    expect(detail.body.data).toMatchObject({ ephemeris: { id: eph.id }, version: 1 });
    expect(detail.body.data.history).toHaveLength(1);
    expect(detail.body.data.history[0]).toMatchObject({
      action: 'ephemeris-recorded',
      actor: 'mati',
      reason: ROCK_DAY.reason,
    });

    const listed = await call('GET', '/api/admin/events', {
      query: { from: '2027-05-01', to: '2027-05-31', priority: 'P1' },
    });
    expect(listed.body.data).toEqual([
      expect.objectContaining({ date: '2027-05-22', editorialYear: 2027 }),
    ]);
    expect((await call('GET', '/api/admin/events/eph_bbbbbbbbbbbbbbbb')).status).toBe(404);
  });

  it('una entidad que no está en el catálogo no se registra', async () => {
    const { call } = setup();
    const response = await call('POST', '/api/admin/events', {
      body: {
        ...ROCK_DAY,
        kind: 'death',
        slug: undefined,
        artistId: 'art_zzzzzzzzzzzz',
        label: 'Fallecimiento',
      },
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });

  it('verifica, corrige con fuentes agregadas, reprioriza y respeta la versión esperada', async () => {
    const { call } = setup();
    const eph = await registered(call);
    const decide = (action: string, requestId: string, expectedVersion: number) =>
      call('POST', `/api/admin/events/${eph.id}/${action}`, {
        body: { requestId, reason: 'Decisión de Mati', expectedVersion },
      });

    expect((await decide('verify', 'e2e-eph-0010', 7)).body.error.code).toBe('VERSION_CONFLICT');
    const verified = await decide('verify', 'e2e-eph-0011', 1);
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({ data: { status: 'verified', revision: 2 } });
    expect(verified.body.eventId).toMatch(/^evt_/);
    expect(verified.body).not.toHaveProperty('lostValidity');

    const corrected = await call('PATCH', `/api/admin/events/${eph.id}`, {
      body: {
        requestId: 'e2e-eph-0012',
        reason: 'La ley dice otro día',
        expectedVersion: 2,
        date: { month: 5, day: 23, precision: 'day' },
        addSources: [{ provider: 'press', reference: 'https://diario.example/n' }],
      },
    });
    expect(corrected.status, JSON.stringify(corrected.body)).toBe(200);
    expect(corrected.body.data).toMatchObject({ day: 23, status: 'pending' });
    expect(corrected.body.data.sources.map((s: { provider: string }) => s.provider)).toEqual([
      'official',
      'press',
    ]);
    expect(corrected.body.warnings).toEqual([expect.stringMatching(/dejó de estar verificada/)]);

    const prioritized = await call('PATCH', `/api/admin/events/${eph.id}`, {
      body: {
        requestId: 'e2e-eph-0013',
        reason: 'No es del núcleo',
        expectedVersion: 3,
        priority: { level: 'P2', year: 2027 },
      },
    });
    expect(prioritized.body.data.priorities['2027']).toMatchObject({ level: 'P2' });

    expect((await decide('reject', 'e2e-eph-0014', 4)).body.data.status).toBe('rejected');
    expect((await decide('reopen', 'e2e-eph-0015', 5)).body.data.status).toBe('pending');
  });

  it('reserva y libera una fecha para una efeméride P1 verificada', async () => {
    const { call } = setup();
    const eph = await registered(call);
    await call('POST', `/api/admin/events/${eph.id}/verify`, {
      body: { requestId: 'e2e-eph-0020', reason: 'Fuente oficial', expectedVersion: 1 },
    });
    const reserve = await call('PUT', '/api/admin/days/2027-05-22/reservation', {
      body: {
        requestId: 'e2e-eph-0021',
        reason: 'Reservo el día',
        ephemerisId: eph.id,
        expectedVersion: 0,
      },
    });
    expect(reserve.status, JSON.stringify(reserve.body)).toBe(200);
    expect(reserve.body.data).toMatchObject({ reservedFor: [eph.id] });

    const wrongDay = await call('PUT', '/api/admin/days/2027-05-21/reservation', {
      body: { requestId: 'e2e-eph-0022', reason: 'x', ephemerisId: eph.id, expectedVersion: 0 },
    });
    expect(wrongDay.status).toBe(422);

    const listed = await call('GET', '/api/admin/reservations', {
      query: { from: '2027-05-01', to: '2027-05-31' },
    });
    expect(listed.body.data).toEqual([
      expect.objectContaining({ date: '2027-05-22', reservedFor: [eph.id] }),
    ]);
    const version = listed.body.data[0].version as number;

    const release = await call('DELETE', '/api/admin/days/2027-05-22/reservation', {
      body: {
        requestId: 'e2e-eph-0023',
        reason: 'Libero',
        expectedVersion: version,
        expectedEphemerisId: eph.id,
      },
    });
    expect(release.status, JSON.stringify(release.body)).toBe(200);
    expect(release.body.data).not.toHaveProperty('reservedFor');
  });

  it('PUT /days/{date} acepta ephemerisId sin excepción (no es un campo desconocido)', async () => {
    const { call } = setup();
    const response = await call('PUT', '/api/admin/days/2027-05-22', {
      body: {
        requestId: 'e2e-eph-0040',
        reason: 'Uso la efeméride reservada',
        entryId: 'ent_inexistente',
        expectedVersion: 0,
        ephemerisId: 'eph_0123456789abcdef',
      },
    });
    expect(response.status, JSON.stringify(response.body)).not.toBe(400);
  });

  it('la reverificación consulta fuera de la orden, registra el chequeo y no repite la consulta', async () => {
    const { call, checks } = setup(async () => ({ outcome: 'unavailable', detail: 'caído' }));
    const eph = await registered(call);
    const body = { requestId: 'e2e-eph-0030', reason: 'Reviso', expectedVersion: 1 };

    const stale = await call('POST', `/api/admin/events/${eph.id}/reverify`, {
      body: { ...body, requestId: 'e2e-eph-0029', expectedVersion: 9 },
    });
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    expect(checks).toEqual([]);

    const first = await call('POST', `/api/admin/events/${eph.id}/reverify`, { body });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data).toMatchObject({
      status: 'pending',
      lastCheck: { outcome: 'unavailable' },
    });
    const replay = await call('POST', `/api/admin/events/${eph.id}/reverify`, { body });
    expect(replay.body).toMatchObject({ replayed: true, eventId: first.body.eventId });
    expect(checks).toEqual([eph.id]);
  });

  it('repetir el mismo PATCH con fuentes agregadas reproduce el resultado, no choca', async () => {
    const { call } = setup();
    const eph = await registered(call);
    const body = {
      requestId: 'e2e-eph-0040',
      reason: 'Otra cita',
      expectedVersion: 1,
      addSources: [{ provider: 'press', reference: 'https://diario.example/n' }],
    };
    const first = await call('PATCH', `/api/admin/events/${eph.id}`, { body });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.data.sources.map((s: { provider: string }) => s.provider)).toEqual([
      'official',
      'press',
    ]);
    const retry = await call('PATCH', `/api/admin/events/${eph.id}`, { body });
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect(retry.body).toMatchObject({ replayed: true, eventId: first.body.eventId });
    expect(retry.body.data).toEqual(first.body.data);
    // Otro cuerpo con el mismo requestId sigue siendo otra orden.
    const other = await call('PATCH', `/api/admin/events/${eph.id}`, {
      body: { ...body, addSources: [{ provider: 'press', reference: 'https://otro.example/m' }] },
    });
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe('REQUEST_REUSED');
  });

  it('la reverificación no reproduce el resultado de otra orden con el mismo requestId', async () => {
    const { call, checks } = setup(async () => ({ outcome: 'confirmed' }));
    const eph = await registered(call);
    const verified = await call('POST', `/api/admin/events/${eph.id}/verify`, {
      body: { requestId: 'rev-dec-0001', reason: 'Fuente oficial', expectedVersion: 1 },
    });
    expect(verified.status).toBe(200);
    for (const expectedVersion of [99, 1]) {
      const reused = await call('POST', `/api/admin/events/${eph.id}/reverify`, {
        body: { requestId: 'rev-dec-0001', reason: 'Fuente oficial', expectedVersion },
      });
      expect(reused.status, JSON.stringify(reused.body)).toBe(409);
      expect(reused.body.error.code).toBe('REQUEST_REUSED');
    }
    expect(checks).toEqual([]);

    const body = { requestId: 'rev-dec-0002', reason: 'Reviso', expectedVersion: 2 };
    const first = await call('POST', `/api/admin/events/${eph.id}/reverify`, { body });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const replay = await call('POST', `/api/admin/events/${eph.id}/reverify`, { body });
    expect(replay.body).toMatchObject({ replayed: true, eventId: first.body.eventId });
    for (const changed of [{ expectedVersion: 3 }, { reason: 'Otro motivo' }]) {
      const reused = await call('POST', `/api/admin/events/${eph.id}/reverify`, {
        body: { ...body, ...changed },
      });
      expect(reused.status, JSON.stringify(reused.body)).toBe(409);
      expect(reused.body.error.code).toBe('REQUEST_REUSED');
    }
    expect(checks).toEqual([eph.id]);
  });

  it('el estado de la recopilación es nulo hasta la primera corrida del mes', async () => {
    const { call, store } = setup();
    expect((await call('GET', '/api/admin/events/collection')).body.data).toBeNull();
    await store.transact([
      {
        type: 'put',
        item: {
          pk: 'JOB',
          date: collectionKey('2026-12'),
          month: '2026-12',
          completed: false,
        },
      },
    ]);
    expect((await call('GET', '/api/admin/events/collection')).body.data).toMatchObject({
      month: '2026-12',
      completed: false,
    });
  });
});

import { describe, expect, it } from 'vitest';
import type { ProtectionView } from '../../src/editorial/x-schedule.ts';
import { addDays } from '../../src/shared/dates.ts';
import { work, world } from '../support/editorial.ts';
import { adminClient } from './support.ts';

const FROM = '2027-02-01';
const X_NOTE = 'A song picked for this test, with a short note written only for X.';

/** Diez fechas seguidas con edición; las tres primeras con nota de X y la primera aprobada. */
async function tenDays() {
  const w = world(Array.from({ length: 10 }, (_, i) => work(i + 1)));
  for (let i = 0; i < 10; i += 1) {
    const id = await w.approved(i + 1);
    await w.service.assign(addDays(FROM, i), id, {}, { requestId: `seed-${i}` });
    if (i < 3) await w.service.setXNote(id, { text: X_NOTE, approve: i === 0 });
  }
  return w;
}

/** Como el cierre semanal: protegido hasta el domingo cerrado, provisorio después. */
const closedThrough = (protectedThrough: string): ProtectionView => ({
  protectedThrough,
  of: (date) => (date <= protectedThrough ? 'protected' : 'provisional'),
});

describe('09b: próximas diez publicaciones de X', () => {
  it('devuelve cada fecha con folio, canción, texto completo, peso, estado y protección', async () => {
    const w = await tenDays();
    const { call } = adminClient({
      service: w.service,
      protection: async () => closedThrough('2027-02-07'),
    });
    const response = await call('GET', '/api/admin/x/next', { query: { from: FROM } });
    expect(response.status).toBe(200);
    const next = response.body.data;
    expect(next).toMatchObject({
      from: FROM,
      to: '2027-02-10',
      timeZone: 'America/Argentina/Buenos_Aires',
      protectedThrough: '2027-02-07',
    });
    expect(next.posts.map((p: { date: string }) => p.date)).toEqual(
      Array.from({ length: 10 }, (_, i) => addDays(FROM, i)),
    );
    expect(next.posts[0]).toMatchObject({
      date: FROM,
      folio: '032',
      title: 'Tema 1',
      artist: 'Artista art_1',
      status: 'approved',
      ready: true,
      protection: 'protected',
    });
    expect(next.posts[0].text).toContain(X_NOTE);
    expect(next.posts[0].text).toContain(`https://daywave.matiasgaleano.dev/tracks/${FROM}`);
    expect(next.posts[0].weight).toBeLessThanOrEqual(280);
    expect(next.posts[1]).toMatchObject({ status: 'pending', ready: false });
    expect(next.posts[5]).toMatchObject({ status: 'incomplete', ready: false });
    expect(next.posts[5].text).toBeUndefined();
    expect(next.posts.slice(7).map((p: { protection: string }) => p.protection)).toEqual([
      'provisional',
      'provisional',
      'provisional',
    ]);
    expect(next.summary).toMatchObject({
      approved: 1,
      pending: 2,
      incomplete: 7,
      ready: 1,
      protected: 7,
      provisional: 3,
      unknown: 0,
    });
  });

  it('no fuerza el reparto 7 + 3: depende del último cierre', async () => {
    const w = await tenDays();
    const { call } = adminClient({
      service: w.service,
      protection: async () => closedThrough('2027-01-31'),
    });
    const next = (await call('GET', '/api/admin/x/next', { query: { from: FROM } })).body.data;
    expect(next.summary).toMatchObject({ protected: 0, provisional: 10 });
  });

  it('sin lectura del cierre marca la protección como desconocida, sin inventarla', async () => {
    const w = await tenDays();
    const { call } = adminClient({ service: w.service });
    const next = (await call('GET', '/api/admin/x/next', { query: { from: FROM } })).body.data;
    expect(next.protectedThrough).toBeNull();
    expect(next.summary.unknown).toBe(10);
  });

  it('consultar no aprueba, no genera textos ni escribe nada', async () => {
    const w = await tenDays();
    const before = JSON.stringify(await w.store.list('ENTRY'));
    const events = (await w.service.history()).length;
    const { call } = adminClient({ service: w.service });
    await call('GET', '/api/admin/x/next', { query: { from: FROM, count: '10' } });
    await call('GET', `/api/admin/editions/${addDays(FROM, 1)}/x`);
    expect(JSON.stringify(await w.store.list('ENTRY'))).toBe(before);
    expect((await w.service.history()).length).toBe(events);
  });

  it('una nota de X faltante no bloquea la publicación web', async () => {
    const w = await tenDays();
    const { call } = adminClient({ service: w.service });
    const edition = (await call('GET', `/api/admin/editions/${addDays(FROM, 5)}/x`)).body.data;
    expect(edition).toMatchObject({ status: 'incomplete', ready: false, protection: 'unknown' });
    expect((await w.projected()).map((t) => t.date)).toContain(addDays(FROM, 5));
  });

  it('aprobar una nota es una orden explícita de Mati, idempotente y versionada', async () => {
    const w = await tenDays();
    const { call } = adminClient({ service: w.service });
    const second = (await call('GET', `/api/admin/editions/${addDays(FROM, 1)}/x`)).body.data;
    const path = `/api/admin/entries/${second.entryId}/x-note`;
    const stale = await call('PUT', path, {
      body: {
        requestId: 'req-xnote-001',
        approve: true,
        reason: 'Texto revisado',
        expectedXRevision: 7,
      },
    });
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const approved = await call('PUT', path, {
      body: {
        requestId: 'req-xnote-002',
        approve: true,
        reason: 'Texto revisado',
        expectedXRevision: 1,
      },
    });
    expect(approved.status).toBe(200);
    expect(await w.service.xNoteState(second.entryId)).toBe('approved');
  });

  it('valida from y count', async () => {
    const w = await tenDays();
    const { call } = adminClient({ service: w.service });
    expect((await call('GET', '/api/admin/x/next', { query: { count: '61' } })).status).toBe(400);
    expect((await call('GET', '/api/admin/x/next', { query: { from: 'mañana' } })).status).toBe(
      400,
    );
  });
});

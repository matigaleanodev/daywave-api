import type { APIGatewayProxyEventV2, Context } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { createApiHandler } from '../../src/api/app.ts';
import { extraSourceFrom } from '../../src/api/extras.ts';
import { createExtraReader } from '../../src/editorial/extra-reader.ts';
import { InMemoryTrackRepository } from '../../src/tracks/in-memory-repository.ts';
import { NOTES, spotify, work, world } from '../support/editorial.ts';
import { adminClient, USER_ARN } from './support.ts';

/**
 * De punta a punta con el servicio editorial real: pedido por la API administrativa y lectura
 * por la API pública, sobre el mismo almacén en memoria.
 */

const DATE = '2027-03-10';
const PUBLISH_AT = '2027-03-10T15:00:00.000Z';
const BEFORE = '2027-03-10T14:59:59.999Z';
const AFTER = '2027-03-10T15:00:00.000Z';

const PUBLIC_KEYS = [
  'album',
  'artist',
  'date',
  'description',
  'descriptionEn',
  'id',
  'publishAt',
  'releaseYear',
  'spotifyTrackId',
  'spotifyUrl',
  'title',
];

async function setup(works = [work(1), work(2), work(3)]) {
  const w = world([...works, work(99)]);
  // Modelo editorial activo: una ordinaria lejana.
  await w.service.assign('2027-12-30', await w.approved(99));
  const reader = createExtraReader(w.store);
  const admin = adminClient({
    service: w.service,
    extras: {
      request: (input, command) => w.service.requestExtra(input, command),
      list: (range) => reader.listExtras(range),
      get: (date, id) => reader.getExtra(date, id),
    },
    now: () => new Date(AFTER),
  });
  const linked = async (n: number) => {
    await w.service.link(`rec_${n}`, spotify(n));
  };
  const order = (body: Record<string, unknown> = {}) =>
    admin.call('POST', '/api/admin/extras', {
      body: {
        requestId: `pedido-${Math.random().toString(36).slice(2)}`,
        reason: 'aniversario del disco',
        date: DATE,
        publishAt: PUBLISH_AT,
        workId: 'wrk_1',
        notes: NOTES,
        ...body,
      },
    });

  async function publicGet(path: string, now: string, query?: Record<string, string>) {
    const tracks = (await w.store.list('TRACK')).map(({ pk: _pk, ...track }) => track);
    const handler = createApiHandler({
      repository: new InMemoryTrackRepository(tracks as never),
      extras: extraSourceFrom(reader),
      now: () => new Date(now),
    });
    const parts = /^\/api\/extras\/([^/]+)\/([^/]+)$/.exec(path);
    const date = /^\/api\/tracks\/(\d{4}-\d{2}-\d{2})$/.exec(path)?.[1];
    const response = (await handler(
      {
        version: '2.0',
        rawPath: path,
        queryStringParameters: query,
        ...(parts && { pathParameters: { date: parts[1], id: parts[2] } }),
        ...(date && { pathParameters: { date } }),
        requestContext: { requestId: 'r', http: { method: 'GET', path } },
      } as unknown as APIGatewayProxyEventV2,
      { getRemainingTimeInMillis: () => 30_000 } as unknown as Context,
    )) as { statusCode: number; body: string };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: response.statusCode, body: JSON.parse(response.body) as any };
  }

  return { ...w, admin, linked, order, publicGet, reader };
}

describe('extraordinarias de punta a punta', () => {
  it('Mati la pide firmada; se ve en la API pública desde su instante y sin datos del pedido', async () => {
    const w = await setup();
    await w.linked(1);
    const created = await w.order();
    expect(created.status).toBe(201);
    expect(created.body.eventId).toEqual(expect.any(String));
    const { id } = created.body.data as { id: string };
    expect(created.body.data.request).toMatchObject({
      reason: 'aniversario del disco',
      actor: 'mati',
      principal: USER_ARN,
    });

    // Antes del instante: ni en el listado ni en el detalle.
    expect((await w.publicGet('/api/extras', BEFORE)).body.data).toEqual([]);
    expect((await w.publicGet(`/api/extras/${DATE}/${id}`, BEFORE)).status).toBe(404);

    // Desde el instante: visible, solo con campos públicos.
    const detail = await w.publicGet(`/api/extras/${DATE}/${id}`, AFTER);
    expect(detail.status).toBe(200);
    expect(Object.keys(detail.body.data as object).sort()).toEqual(PUBLIC_KEYS);
    expect(detail.body.data).toMatchObject({ date: DATE, id, publishAt: PUBLISH_AT });
    const serialized = JSON.stringify(detail.body);
    for (const leak of ['aniversario', 'mati', USER_ARN, 'wrk_1', 'rec_1', 'eventId']) {
      expect(serialized).not.toContain(leak);
    }
    const list = await w.publicGet('/api/extras', AFTER);
    expect(list.body.data).toEqual([detail.body.data]);

    // La lectura administrativa sí muestra el pedido y si ya está publicada.
    const adminDetail = await w.admin.call('GET', `/api/admin/extras/${DATE}/${id}`);
    expect(adminDetail.status).toBe(200);
    expect(adminDetail.body.data).toMatchObject({ published: true, request: { actor: 'mati' } });
  });

  it('no toca la programación ordinaria ni sus rutas', async () => {
    const w = await setup();
    await w.service.assign(DATE, await w.approved(2));
    await w.linked(1);
    const before = await w.store.list('TRACK');
    const today = await w.publicGet('/api/tracks/today', AFTER);
    const byDate = await w.publicGet(`/api/tracks/${DATE}`, AFTER);

    expect((await w.order()).status).toBe(201);

    expect(await w.store.list('TRACK')).toEqual(before);
    expect(await w.publicGet('/api/tracks/today', AFTER)).toEqual(today);
    expect(await w.publicGet(`/api/tracks/${DATE}`, AFTER)).toEqual(byDate);
    const listed = await w.publicGet('/api/tracks', AFTER);
    expect(JSON.stringify(listed.body)).not.toContain('Tema 1');
  });

  it('sin motivo o sin firma no crea nada', async () => {
    const w = await setup();
    await w.linked(1);
    const withoutReason = await w.admin.call('POST', '/api/admin/extras', {
      body: {
        requestId: 'sin-motivo',
        date: DATE,
        publishAt: PUBLISH_AT,
        workId: 'wrk_1',
        notes: NOTES,
      },
    });
    expect(withoutReason.status).toBe(400);
    const unsigned = await w.admin.call('POST', '/api/admin/extras', {
      body: {
        requestId: 'sin-firma',
        reason: 'x',
        date: DATE,
        publishAt: PUBLISH_AT,
        workId: 'wrk_1',
        notes: NOTES,
      },
      iam: null,
    });
    expect(unsigned.status).toBe(403);
    expect(await w.store.list('EXTRA')).toEqual([]);
  });

  it('repetir el pedido es idempotente; reusar el id con otra orden falla', async () => {
    const w = await setup();
    await w.linked(1);
    await w.linked(2);
    const first = await w.order({ requestId: 'repetido' });
    const again = await w.order({ requestId: 'repetido' });
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ replayed: true, eventId: first.body.eventId });
    expect(again.body.data.id).toBe(first.body.data.id);
    const reused = await w.order({ requestId: 'repetido', workId: 'wrk_2' });
    expect(reused.status).toBe(409);
    expect(reused.body.error.code).toBe('REQUEST_REUSED');
    expect(await w.store.list('EXTRA')).toHaveLength(1);
  });

  it('dos el mismo día conviven; la misma obra en el año no (D-1) ni con veto', async () => {
    const w = await setup();
    for (const n of [1, 2, 3]) await w.linked(n);
    expect((await w.order()).status).toBe(201);
    expect((await w.order({ workId: 'wrk_2' })).status).toBe(201);

    const repeated = await w.order({ date: '2027-05-01', publishAt: '2027-05-01T12:00:00Z' });
    expect(repeated.status).toBe(422);
    expect(JSON.stringify(repeated.body)).toContain('work-repeat');

    await w.service.setVeto('work', 'wrk_3', true, { reason: 'no va' });
    const vetoed = await w.order({ workId: 'wrk_3' });
    expect(vetoed.status).toBe(422);
    expect(JSON.stringify(vetoed.body)).toContain('veto-work');

    const list = await w.publicGet('/api/extras', AFTER);
    expect((list.body.data as { date: string }[]).map((e) => e.date)).toEqual([DATE, DATE]);
  });

  it('pedidos simultáneos de la misma obra: queda una sola', async () => {
    const w = await setup();
    await w.linked(1);
    const results = await Promise.all([
      w.order(),
      w.order({ date: '2027-04-01', publishAt: '2027-04-01T00:00:00Z' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(await w.store.list('EXTRA')).toHaveLength(1);
  });

  it('el ensayo evalúa por HTTP sin escribir', async () => {
    const w = await setup();
    await w.linked(1);
    const dry = await w.order({ dryRun: true });
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({ dryRun: true, eventId: null });
    expect(await w.store.list('EXTRA')).toEqual([]);
  });

  it('el listado administrativo filtra por año y marca lo aún no publicado', async () => {
    const w = await setup();
    await w.linked(1);
    await w.linked(2);
    await w.order();
    await w.order({ workId: 'wrk_2', date: '2027-03-20', publishAt: '2027-03-20T10:00:00Z' });
    const listed = await w.admin.call('GET', '/api/admin/extras', { query: { year: '2027' } });
    expect(listed.status).toBe(200);
    const rows = listed.body.data as { editionDate: string; published: boolean }[];
    expect(rows.map((r) => [r.editionDate, r.published])).toEqual([
      [DATE, true],
      ['2027-03-20', false],
    ]);
    const none = await w.admin.call('GET', '/api/admin/extras', { query: { year: '2028' } });
    expect(none.body.data).toEqual([]);
  });
});

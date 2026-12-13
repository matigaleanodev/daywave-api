import { describe, expect, it } from 'vitest';
import { ADMIN_ROUTE_KEYS } from '../../src/admin/route-table.ts';
import { createAlertService } from '../../src/editorial/alerts.ts';
import { createBankService } from '../../src/editorial/bank.ts';
import { NOTES, work, world } from '../support/editorial.ts';
import { adminClient } from './support.ts';

const DATE = '2027-02-01';
const cmd = (requestId: string, extra: Record<string, unknown> = {}) => ({ requestId, ...extra });

function setup(works = [work(1), work(2)]) {
  const w = world(works);
  return { w, ...adminClient({ service: w.service }) };
}

describe('API admin: acceso', () => {
  it('rechaza un evento sin contexto IAM o de otra cuenta, sin tocar datos', async () => {
    const { call, w } = setup();
    const id = await w.approved(1);
    const anonymous = await call('PUT', `/api/admin/days/${DATE}`, {
      body: cmd('req-anon-0001', { entryId: id }),
      iam: null,
    });
    expect(anonymous.status).toBe(403);
    expect(anonymous.body.error).toEqual({
      code: 'FORBIDDEN',
      message: 'Forbidden',
      requestId: 'apigw-1',
    });
    const other = await call('GET', '/api/admin/entries', { iam: { accountId: '111111111111' } });
    expect(other.status).toBe(403);
    expect(await w.store.list('DAY')).toEqual([]);
  });

  it('responde sin cache ni CORS y con el id de la solicitud', async () => {
    const { call } = setup();
    const response = await call('GET', '/api/admin/entries');
    expect(response.status).toBe(200);
    expect(response.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-request-id': 'apigw-1',
    });
  });

  it('una ruta inexistente es 404 con el contrato de error', async () => {
    const { call } = setup();
    const response = await call('GET', '/api/admin/nada');
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('ROUTE_NOT_FOUND');
  });

  it('cada ruta declarada tiene su handler', async () => {
    const { call } = setup();
    for (const key of ADMIN_ROUTE_KEYS) {
      const [method, path] = key.split(' ') as [string, string];
      const concrete = path
        .replace('{date}', DATE)
        .replace('{key}', DATE)
        .replace('{scope}', 'work')
        .replace('{id}', 'wrk_1');
      const response = await call(method, concrete);
      expect(response.body.error?.code, key).not.toBe('ROUTE_NOT_FOUND');
    }
  });

  it('registra una línea por solicitud sin cuerpos ni textos', async () => {
    const { call, logs, w } = setup();
    const id = await w.approved(1);
    await call('PUT', `/api/admin/days/${DATE}`, {
      body: cmd('req-log-00001', { entryId: id, reason: 'Texto que no va al log' }),
    });
    expect(logs).toHaveLength(1);
    const line = JSON.parse(logs[0]!);
    expect(line).toMatchObject({
      event: 'admin-request',
      requestId: 'apigw-1',
      route: `PUT /api/admin/days/${DATE}`,
      status: 200,
      commandId: 'req-log-00001',
      dryRun: false,
      replayed: false,
    });
    expect(logs[0]).not.toMatch(/Tema 1|Texto que no va|Artista/);
  });
});

describe('API admin: sin carga inicial', () => {
  it('no escribe ni activa el modelo editorial; las lecturas y los ensayos siguen', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    const { call } = adminClient({ service: w.service, modelActive: () => Promise.resolve(false) });
    const path = `/api/admin/days/${DATE}`;
    const write = await call('PUT', path, { body: cmd('req-inactive-01', { entryId: id }) });
    expect(write.status).toBe(409);
    expect(write.body.error.code).toBe('EDITORIAL_MODEL_INACTIVE');
    const veto = await call('PUT', '/api/admin/vetoes/work/wrk_1', {
      body: cmd('req-inactive-02', { reason: 'prueba' }),
    });
    expect(veto.body.error.code).toBe('EDITORIAL_MODEL_INACTIVE');
    const dry = await call('PUT', path, {
      body: cmd('req-inactive-03', { entryId: id, dryRun: true }),
    });
    expect(dry.status).toBe(200);
    expect((await call('GET', '/api/admin/entries')).status).toBe(200);
    expect(await w.store.get('CONFIG', 'editorial-model')).toBeNull();
    expect(await w.store.list('DAY')).toEqual([]);
  });
});

describe('API admin: validación estricta', () => {
  it('exige JSON, requestId y rechaza campos desconocidos', async () => {
    const { call, w } = setup();
    const id = await w.approved(1);
    const path = `/api/admin/days/${DATE}`;
    const noType = await call('PUT', path, {
      body: cmd('req-type-0001', { entryId: id }),
      headers: { 'content-type': 'text/plain' },
    });
    expect(noType.status).toBe(415);
    expect((await call('PUT', path, { rawBody: '{nope' })).body.error.code).toBe('INVALID_BODY');
    expect((await call('PUT', path, { body: [] })).body.error.message).toMatch(/JSON object/);
    expect((await call('PUT', path, { body: { entryId: id } })).body.error.message).toBe(
      'requestId is required',
    );
    const extra = await call('PUT', path, { body: cmd('req-extra-001', { entryId: id, x: 1 }) });
    expect(extra.status).toBe(400);
    expect(extra.body.error.message).toBe('Unknown fields: x');
    const badType = await call('PUT', path, { body: cmd('req-bad-00001', { entryId: 5 }) });
    expect(badType.body.error.message).toBe('entryId must be a string');
    const shortId = await call('PUT', path, { body: cmd('short', { entryId: id }) });
    expect(shortId.body.error.message).toBe('requestId has an invalid format');
    expect(await w.store.list('DAY')).toEqual([]);
  });

  it('solo acepta requestId que el dominio también acepta', async () => {
    const { call, w } = setup();
    const id = await w.approved(1);
    const path = `/api/admin/days/${DATE}`;
    for (const requestId of ['req.probe-02', 'req:probe-02', `r${'x'.repeat(100)}`]) {
      const response = await call('PUT', path, { body: cmd(requestId, { entryId: id }) });
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('INVALID_BODY');
    }
    const longest = await call('PUT', path, {
      body: cmd(`r${'x'.repeat(99)}`, { entryId: id }),
    });
    expect(longest.status).toBe(200);
  });

  it('limita el tamaño del cuerpo', async () => {
    const { call } = setup();
    const response = await call('PUT', '/api/admin/entries/ent_1/x-note', {
      rawBody: JSON.stringify(cmd('req-big-00001', { text: 'x'.repeat(17_000) })),
    });
    expect(response.status).toBe(413);
  });

  it('valida parámetros de ruta y de consulta', async () => {
    const { call } = setup();
    expect((await call('GET', '/api/admin/days/2027-02-30/decision')).status).toBe(400);
    expect((await call('GET', '/api/admin/entries/a%20b')).body.error.code).toBe(
      'INVALID_PATH_PARAMETER',
    );
    const unknownQuery = await call('GET', '/api/admin/entries', { query: { foo: '1' } });
    expect(unknownQuery.body.error).toMatchObject({
      code: 'INVALID_QUERY_PARAMETER',
      message: 'foo: unknown parameter',
    });
    const range = await call('GET', '/api/admin/calendar', {
      query: { from: '2027-01-01', to: '2027-06-01' },
    });
    expect(range.body.error.message).toMatch(/at most 62 days/);
    expect((await call('GET', '/api/admin/calendar')).body.error.message).toBe('from: is required');
    const scope = await call('PUT', '/api/admin/vetoes/album/wrk_1', {
      body: cmd('req-scope-001', { reason: 'x' }),
    });
    expect(scope.body.error.message).toBe('scope: must be one of work, artist');
  });

  it('una excepción editorial se valida campo por campo', async () => {
    const { call, w } = setup();
    const id = await w.approved(1);
    const response = await call('PUT', `/api/admin/days/${DATE}`, {
      body: cmd('req-exc-00001', { entryId: id, exception: { kind: 'E-9', reason: 'x' } }),
    });
    expect(response.body.error.message).toBe('exception.kind must be E-1, E-2 or E-3');
  });
});

describe('API admin: casos de uso', () => {
  it('asigna una fecha, es idempotente por requestId y lo deja en el historial', async () => {
    const { call, w } = setup();
    const id = await w.approved(1);
    const path = `/api/admin/days/${DATE}`;
    const first = await call('PUT', path, { body: cmd('req-assign-01', { entryId: id }) });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      data: { date: DATE, entryId: id, pinned: false },
      requestId: 'req-assign-01',
      dryRun: false,
      replayed: false,
    });
    const replay = await call('PUT', path, { body: cmd('req-assign-01', { entryId: id }) });
    expect(replay.body.replayed).toBe(true);
    const reused = await call('PUT', path, {
      body: cmd('req-assign-01', { entryId: id, replace: true }),
    });
    expect(reused.status).toBe(409);
    expect(reused.body.error.code).toBe('REQUEST_REUSED');
    const history = await call('GET', '/api/admin/history', { query: { date: DATE } });
    expect(history.body.data.map((e: { action: string }) => e.action)).toContain('assigned');
    expect(history.body.data.every((e: { actor: string }) => e.actor === 'mati')).toBe(true);
  });

  it('dryRun evalúa sin escribir', async () => {
    const { call, w } = setup();
    const id = await w.approved(1);
    const response = await call('PUT', `/api/admin/days/${DATE}`, {
      body: cmd('req-dry-00001', { entryId: id, dryRun: true }),
    });
    expect(response.body.dryRun).toBe(true);
    expect(await w.store.list('DAY')).toEqual([]);
  });

  it('traduce los errores del dominio a su código HTTP', async () => {
    const { call, w } = setup();
    const one = await w.approved(1);
    const two = await w.approved(2);
    await call('PUT', `/api/admin/days/${DATE}`, { body: cmd('req-err-00001', { entryId: one }) });
    const taken = await call('PUT', `/api/admin/days/${DATE}`, {
      body: cmd('req-err-00002', { entryId: two }),
    });
    expect([taken.status, taken.body.error.code]).toEqual([409, 'DATE_TAKEN']);
    await call('PUT', `/api/admin/days/${DATE}/pin`, { body: cmd('req-err-00003') });
    const pinned = await call('PUT', `/api/admin/days/${DATE}`, {
      body: cmd('req-err-00004', { entryId: two, replace: true }),
    });
    expect([pinned.status, pinned.body.error.code]).toEqual([423, 'PINNED']);
    const conflict = await call('DELETE', `/api/admin/days/${DATE}/pin`, {
      body: cmd('req-err-00005', { expectedEntryId: two }),
    });
    expect([conflict.status, conflict.body.error.code]).toEqual([409, 'VERSION_CONFLICT']);
    const missing = await call('GET', '/api/admin/entries/ent_nope');
    expect([missing.status, missing.body.error.code]).toEqual([404, 'NOT_FOUND']);
    const candidate = (await w.service.propose({ workId: 'wrk_2', notes: NOTES })).data.id;
    const unapproved = await call('PUT', '/api/admin/days/2027-02-10', {
      body: cmd('req-err-00006', { entryId: candidate }),
    });
    expect([unapproved.status, unapproved.body.error.code]).toEqual([422, 'RULE_VIOLATION']);
    expect(unapproved.body.error.requestId).toBe('apigw-1');
  });

  it('asigna condicionado a la ocupación esperada de la fecha', async () => {
    const { call, w } = setup();
    const one = await w.approved(1);
    const two = await w.approved(2);
    const path = `/api/admin/days/${DATE}`;
    const stale = await call('PUT', path, {
      body: cmd('req-exp-00001', { entryId: one, expectedEntryId: two }),
    });
    expect([stale.status, stale.body.error.code]).toEqual([409, 'VERSION_CONFLICT']);
    const empty = await call('PUT', path, {
      body: cmd('req-exp-00002', { entryId: one, expectedEntryId: null }),
    });
    expect(empty.status).toBe(200);
    const swapped = await call('PUT', path, {
      body: cmd('req-exp-00003', { entryId: two, replace: true, expectedEntryId: one }),
    });
    expect(swapped.body.data).toMatchObject({ entryId: two });
    const invalid = await call('PUT', path, {
      body: cmd('req-exp-00004', { entryId: one, expectedEntryId: 7 }),
    });
    expect([invalid.status, invalid.body.error.code]).toEqual([400, 'INVALID_BODY']);
  });

  it('una fecha ya visible no cambia: 410', async () => {
    const { call, w } = setup();
    const one = await w.approved(1);
    const two = await w.approved(2);
    await w.service.assign(DATE, one);
    w.clock.now = new Date('2027-02-01T12:00:00Z');
    const response = await call('PUT', `/api/admin/days/${DATE}`, {
      body: cmd('req-vis-00001', { entryId: two, replace: true }),
    });
    expect([response.status, response.body.error.code]).toEqual([410, 'ALREADY_VISIBLE']);
  });

  it('pospone, rechaza con motivo obligatorio y aprueba con revisión esperada', async () => {
    const { call, w } = setup();
    const one = await w.approved(1);
    await w.service.assign(DATE, one);
    const postponed = await call('POST', `/api/admin/days/${DATE}/postpone`, {
      body: cmd('req-post-0001', { expectedEntryId: one, reason: 'Mejor en marzo' }),
    });
    expect(postponed.body.data.state).toBe('candidate');
    const noReason = await call('POST', `/api/admin/entries/${one}/reject`, {
      body: cmd('req-rej-00001'),
    });
    expect(noReason.body.error.message).toBe('reason is required');
    const stale = await call('POST', `/api/admin/entries/${one}/approve`, {
      body: cmd('req-app-00001', { expectedRevision: 99 }),
    });
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const rejected = await call('POST', `/api/admin/entries/${one}/reject`, {
      body: cmd('req-rej-00002', { reason: 'No va este año' }),
    });
    expect(rejected.body.data.state).toBe('rejected');
  });

  it('veta y revoca con motivo, y lista los vetos por estado', async () => {
    const { call } = setup();
    const vetoed = await call('PUT', '/api/admin/vetoes/work/wrk_2', {
      body: cmd('req-veto-0001', { reason: 'No encaja' }),
    });
    expect(vetoed.body.data).toMatchObject({ scope: 'work', targetId: 'wrk_2', active: true });
    expect((await call('GET', '/api/admin/vetoes')).body.data).toHaveLength(1);
    await call('DELETE', '/api/admin/vetoes/work/wrk_2', {
      body: cmd('req-veto-0002', { reason: 'Revisado' }),
    });
    expect((await call('GET', '/api/admin/vetoes')).body.data).toEqual([]);
    const all = await call('GET', '/api/admin/vetoes', { query: { status: 'all' } });
    expect(all.body.data).toMatchObject([{ targetId: 'wrk_2', active: false }]);
  });

  it('inspecciona entradas, calendario y decisión de una fecha', async () => {
    const { call, w } = setup();
    const one = await w.approved(1);
    await w.service.assign(DATE, one);
    const entries = await call('GET', '/api/admin/entries', { query: { state: 'approved' } });
    expect(entries.body.data.map((e: { entry: { id: string } }) => e.entry.id)).toEqual([one]);
    expect((await call('GET', `/api/admin/entries/${one}`)).body.data.status).toBe('approved');
    const calendar = await call('GET', '/api/admin/calendar', {
      query: { from: '2027-02-01', to: '2027-02-28' },
    });
    expect(calendar.body.data).toMatchObject([{ date: DATE, entryId: one, visible: false }]);
    const why = await call('GET', `/api/admin/days/${DATE}/decision`);
    expect(why.body.data.evaluation).toBeDefined();
  });

  it('banco y avisos responden 501 hasta cablear sus servicios, y los usan cuando están', async () => {
    const { call } = setup();
    expect((await call('GET', '/api/admin/bank')).status).toBe(501);
    expect((await call('GET', '/api/admin/alerts')).body.error.code).toBe('NOT_IMPLEMENTED');
    const w = world([work(1)]);
    const calls: unknown[] = [];
    const wired = adminClient({
      service: w.service,
      bank: {
        bank: async () => ({ entryIds: [] }),
        setBank: async (entryIds, command) => {
          calls.push({ entryIds, command });
          return {
            data: { entryIds },
            warnings: [],
            requestId: command.requestId!,
            dryRun: false,
            replayed: false,
          };
        },
      },
      alerts: { list: async (filter) => [{ filter }] as never },
    });
    expect((await wired.call('GET', '/api/admin/bank')).body.data).toEqual({ entryIds: [] });
    const set = await wired.call('PUT', '/api/admin/bank', {
      body: cmd('req-bank-0001', { entryIds: ['ent_1', 'ent_2'] }),
    });
    expect(set.status).toBe(200);
    expect(calls).toEqual([
      {
        entryIds: ['ent_1', 'ent_2'],
        command: { requestId: 'req-bank-0001', actor: 'mati' },
      },
    ]);
    const dup = await wired.call('PUT', '/api/admin/bank', {
      body: cmd('req-bank-0002', { entryIds: ['ent_1', 'ent_1'] }),
    });
    expect(dup.body.error.message).toBe('entryIds has duplicates');
    const alerts = await wired.call('GET', '/api/admin/alerts', { query: { level: 'critical' } });
    expect(alerts.body.data).toEqual([{ filter: { level: 'critical' } }]);
  });

  it('lista los avisos abiertos del servicio real, por nivel', async () => {
    const w = world([work(1)]);
    const alerts = createAlertService({ store: w.store, now: () => w.clock.now });
    await alerts.raise({
      kind: 'schedule-gap',
      key: 'schedule-gap#2027-02-03',
      level: 'critical',
      summary: '2027-02-03 sin edición',
      date: '2027-02-03',
    });
    const { call } = adminClient({ service: w.service, alerts });
    const critical = await call('GET', '/api/admin/alerts', { query: { level: 'critical' } });
    expect(critical.body.data).toMatchObject([{ key: 'schedule-gap#2027-02-03', status: 'open' }]);
    const decision = await call('GET', '/api/admin/alerts', { query: { level: 'decision' } });
    expect(decision.body.data).toEqual([]);
    expect((await call('GET', '/api/admin/alerts', { query: { level: 'x' } })).status).toBe(400);
  });

  it('fija y lee el banco de reservas con el servicio real, con dryRun y validación', async () => {
    const w = world([work(1), work(2)]);
    const one = await w.approved(1);
    const two = await w.approved(2);
    const bank = createBankService({ store: w.store, catalog: w.catalog, now: () => w.clock.now });
    const { call } = adminClient({ service: w.service, bank });
    const empty = await call('GET', '/api/admin/bank');
    expect(empty.body.data).toMatchObject({ entryIds: [], size: 7, missing: 7 });
    const dry = await call('PUT', '/api/admin/bank', {
      body: cmd('req-bank-real1', { entryIds: [one, two], dryRun: true }),
    });
    expect(dry.body).toMatchObject({ dryRun: true, data: { entryIds: [one, two] } });
    expect((await call('GET', '/api/admin/bank')).body.data.entryIds).toEqual([]);
    const set = await call('PUT', '/api/admin/bank', {
      body: cmd('req-bank-real2', { entryIds: [two, one], reason: 'orden de Mati' }),
    });
    expect(set.status).toBe(200);
    expect((await call('GET', '/api/admin/bank')).body.data).toMatchObject({
      entryIds: [two, one],
      missing: 5,
    });
    const tooMany = await call('PUT', '/api/admin/bank', {
      body: cmd('req-bank-real3', { entryIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] }),
    });
    expect([tooMany.status, tooMany.body.error.code]).toEqual([400, 'INVALID_BODY']);
    const unknown = await call('PUT', '/api/admin/bank', {
      body: cmd('req-bank-real4', { entryIds: ['ent_nope'] }),
    });
    expect(unknown.status).toBe(422);
  });
});

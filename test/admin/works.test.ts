import { describe, expect, it } from 'vitest';
import { DynamoCatalogRepository } from '../../src/catalog/dynamo-repository.ts';
import { createResolver, type SongInput } from '../../src/catalog/resolve.ts';
import type { Work } from '../../src/catalog/types.ts';
import { DynamoEditorialStore } from '../../src/editorial/dynamo-store.ts';
import { createEditorialService } from '../../src/editorial/service.ts';
import { clock as sourceClock, fakeSources, SONG, type Fault } from '../support/catalog-fakes.ts';
import { artist, BEFORE_LAUNCH, NOTES, spotify, work } from '../support/editorial.ts';
import { fakeDynamo } from '../support/fake-dynamo.ts';
import { adminClient, USER_ARN } from './support.ts';

const DATE = '2027-02-01';
const CREATE = { title: 'Faro Azul', artist: 'Los Inventados' };
const cmd = (requestId: string, extra: Record<string, unknown> = {}) => ({
  requestId,
  reason: 'alta de catálogo',
  ...extra,
});

/** Una sola tabla (como en producción): catálogo y modelo editorial sobre el mismo DynamoDB. */
function setup({ works = [] as Work[], fault = {} as Fault, active = true } = {}) {
  const db = fakeDynamo();
  for (const w of works) {
    db.items.set(`WORK|${w.id}`, { pk: 'WORK', date: w.id, version: w.version, data: w });
    const artistId = w.artistIds[0] as string;
    db.items.set(`CATART|${artistId}`, {
      pk: 'CATART',
      date: artistId,
      version: 1,
      data: artist(artistId),
    });
  }
  const catalog = new DynamoCatalogRepository(db.client, db.table);
  const store = new DynamoEditorialStore(db.client, db.table);
  const clock = { now: BEFORE_LAUNCH };
  let sequence = 0;
  const service = createEditorialService({
    store,
    catalog,
    now: () => clock.now,
    newId: () => String((sequence += 1)).padStart(4, '0'),
  });
  const faults = {
    current: fault,
    extra: [] as { source: 'musicbrainz'; step: string; error: string }[],
  };
  const calls: SongInput[] = [];
  let during: (() => void) | undefined;
  const resolve = async (input: SongInput) => {
    calls.push(input);
    const result = await createResolver(fakeSources([SONG], faults.current), sourceClock)(input);
    during?.();
    return { ...result, failures: [...result.failures, ...faults.extra] };
  };
  const client = adminClient({
    service,
    catalog,
    resolve,
    modelActive: () => Promise.resolve(active),
  });
  const items = (pk: string) => [...db.items.values()].filter((item) => item.pk === pk);
  const events = () => items('EVENT#2026').map((item) => item.data as Record<string, unknown>);
  return {
    ...client,
    db,
    service,
    clock,
    calls,
    faults,
    items,
    events,
    duringResolve: (fn: () => void) => (during = fn),
  };
}

/** Propone, aprueba, enlaza y asigna la obra 1 a `DATE`: queda proyectada. */
async function scheduled(service: ReturnType<typeof setup>['service']) {
  const { data } = await service.propose({ workId: 'wrk_1', notes: NOTES });
  await service.approve(data.id);
  await service.link(data.recordingId, spotify(1));
  await service.assign(DATE, data.id, { expectedVersion: 0 });
  return data.id;
}

describe('POST /works', () => {
  it('crea la obra con procedencia, auditoría del principal e idempotencia', async () => {
    const { call, items, events, calls } = setup();
    const response = await call('POST', '/api/admin/works', { body: cmd('req-work-0001', CREATE) });
    expect(response.status).toBe(201);
    const created = response.body.data.work as Work;
    expect(created).toMatchObject({ identity: 'linked', version: 1 });
    expect(created.id).toMatch(/^wrk_/);
    expect(response.body.data.failures).toEqual([]);
    expect(response.body.eventId).toMatch(/^evt_/);
    expect(items('WORK')).toHaveLength(1);
    expect(items('CATART')).toHaveLength(1);
    expect(items('XREF').length).toBeGreaterThan(0);
    expect(events()).toEqual([
      expect.objectContaining({
        id: response.body.eventId,
        action: 'work-created',
        workId: created.id,
        principal: USER_ARN,
        reason: 'alta de catálogo',
        requestId: 'req-work-0001',
      }),
    ]);

    const replay = await call('POST', '/api/admin/works', { body: cmd('req-work-0001', CREATE) });
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual({ ...response.body, replayed: true });
    // La repetición no vuelve a consultar proveedores.
    expect(calls).toHaveLength(1);
    expect(items('WORK')).toHaveLength(1);

    const reused = await call('POST', '/api/admin/works', {
      body: cmd('req-work-0001', { ...CREATE, title: 'Otra' }),
    });
    expect(reused.status).toBe(409);
    expect(reused.body.error.code).toBe('REQUEST_REUSED');
  });

  it('acepta datos editoriales y los guarda como aprobados', async () => {
    const { call } = setup();
    const response = await call('POST', '/api/admin/works', {
      body: cmd('req-work-0002', { ...CREATE, album: 'Primer Disco', year: 1991 }),
    });
    expect(response.status).toBe(201);
    const work = response.body.data.work as Work;
    const recording = work.recordings.find((r) => r.id === work.preferredRecordingId);
    expect(recording?.album).toMatchObject({ value: 'Primer Disco', source: 'editorial' });
    expect(recording?.year).toMatchObject({ value: 1991, source: 'editorial' });
  });

  it('sin MusicBrainz crea una identidad provisional y responde 202', async () => {
    const { call } = setup({ fault: { artist: true } });
    const response = await call('POST', '/api/admin/works', { body: cmd('req-work-0003', CREATE) });
    expect(response.status).toBe(202);
    expect(response.body.data.work.identity).toBe('provisional');
    expect(response.body.data.failures).toEqual(
      expect.arrayContaining([expect.objectContaining({ source: 'musicbrainz' })]),
    );
    // Solo fuente y paso: nada de URLs ni mensajes del proveedor.
    for (const failure of response.body.data.failures) {
      expect(Object.keys(failure).sort()).toEqual(['source', 'step']);
    }
  });

  it('impide duplicados sin consultar proveedores', async () => {
    const { call, items, calls } = setup();
    await call('POST', '/api/admin/works', { body: cmd('req-work-0004', CREATE) });
    const duplicate = await call('POST', '/api/admin/works', {
      body: cmd('req-work-0005', CREATE),
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('ALREADY_EXISTS');
    expect(calls).toHaveLength(1);
    expect(items('WORK')).toHaveLength(1);
  });

  it('impide el duplicado que solo se descubre al resolver (mismo MBID con otro nombre)', async () => {
    const { call, items } = setup();
    await call('POST', '/api/admin/works', { body: cmd('req-work-0006', CREATE) });
    const alias = await call('POST', '/api/admin/works', {
      body: cmd('req-work-0007', { ...CREATE, title: 'Faro Azul (Remaster)' }),
    });
    expect(alias.status).toBe(409);
    expect(alias.body.error.code).toBe('ALREADY_EXISTS');
    expect(items('WORK')).toHaveLength(1);
    expect(items('REQ')).toHaveLength(1);
  });

  it('valida estrictamente sin tocar datos ni proveedores', async () => {
    const { call, calls, items } = setup();
    const bodies = [
      { requestId: 'req-work-0008', ...CREATE },
      cmd('req-work-0009', { artist: 'Los Inventados' }),
      cmd('req-work-0010', { ...CREATE, provider: 'spotify' }),
      cmd('req-work-0011', { ...CREATE, url: 'https://example.com' }),
      cmd('req-work-0012', { ...CREATE, year: 'mil' }),
      cmd('req-work-0013', { ...CREATE, title: 'x'.repeat(301) }),
      { ...CREATE, reason: 'sin id' },
    ];
    for (const body of bodies) {
      const response = await call('POST', '/api/admin/works', { body });
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.body.error.code).toBe('INVALID_BODY');
    }
    expect(calls).toHaveLength(0);
    expect(items('WORK')).toHaveLength(0);
  });

  it('dryRun propone sin escribir', async () => {
    const { call, db } = setup();
    const response = await call('POST', '/api/admin/works', {
      body: cmd('req-work-0014', { ...CREATE, dryRun: true }),
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ dryRun: true, eventId: null });
    expect(response.body.data.work.identity).toBe('linked');
    expect(db.items.size).toBe(0);
  });

  it('exige IAM de la cuenta y el modelo activo, antes de consultar proveedores', async () => {
    const { call, calls, db } = setup();
    const anonymous = await call('POST', '/api/admin/works', {
      body: cmd('req-work-0015', CREATE),
      iam: null,
    });
    expect(anonymous.status).toBe(403);
    const other = await call('POST', '/api/admin/works', {
      body: cmd('req-work-0016', CREATE),
      iam: { accountId: '111111111111', userArn: 'arn:aws:iam::111111111111:user/x' },
    });
    expect(other.status).toBe(403);
    const inactive = setup({ active: false });
    const blocked = await inactive.call('POST', '/api/admin/works', {
      body: cmd('req-work-0017', CREATE),
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('EDITORIAL_MODEL_INACTIVE');
    expect([...calls, ...inactive.calls]).toHaveLength(0);
    expect(db.items.size + inactive.db.items.size).toBe(0);
  });

  it('el log de acceso no lleva títulos ni artistas', async () => {
    const { call, logs } = setup();
    await call('POST', '/api/admin/works', { body: cmd('req-work-0018', CREATE) });
    expect(logs.join('\n')).not.toMatch(/Faro|Inventados/);
  });
});

describe('PATCH /works/{id}', () => {
  const correction = (requestId: string, extra: Record<string, unknown> = {}) =>
    cmd(requestId, {
      expectedVersion: 1,
      field: 'album',
      value: 'Disco Corregido',
      source: 'librillo del disco',
      reason: 'corrección de álbum',
      ...extra,
    });

  it('corrige con la versión vigente, conserva referencias y audita', async () => {
    const { call, events, items } = setup({ works: [work(1)] });
    const response = await call('PATCH', '/api/admin/works/wrk_1', {
      body: correction('req-fix-00001'),
    });
    expect(response.status).toBe(200);
    const fixed = response.body.data as Work;
    expect(fixed.version).toBe(2);
    expect(fixed.id).toBe('wrk_1');
    expect(fixed.recordings.map((r) => r.id)).toEqual(['rec_1', 'rec_1b']);
    expect(fixed.recordings[0]?.album).toMatchObject({
      value: 'Disco Corregido',
      source: 'editorial',
      reference: 'correct: librillo del disco',
    });
    expect(events()).toEqual([
      expect.objectContaining({
        action: 'work-corrected',
        workId: 'wrk_1',
        principal: USER_ARN,
        reason: 'corrección de álbum',
        before: { version: 1 },
        after: { version: 2, field: 'album' },
      }),
    ]);
    expect(items('WORK')[0]?.version).toBe(2);
    const replay = await call('PATCH', '/api/admin/works/wrk_1', {
      body: correction('req-fix-00001'),
    });
    expect(replay.body).toEqual({ ...response.body, replayed: true });
  });

  it('rechaza una versión obsoleta sin escribir', async () => {
    const { call, items } = setup({ works: [work(1)] });
    const response = await call('PATCH', '/api/admin/works/wrk_1', {
      body: correction('req-fix-00002', { expectedVersion: 0 }),
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('VERSION_CONFLICT');
    expect(items('WORK')[0]?.version).toBe(1);
    expect(items('REQ')).toHaveLength(0);
  });

  it('valida campo, valor, fuente, motivo y versión', async () => {
    const { call } = setup({ works: [work(1)] });
    const invalid = [
      correction('req-fix-00003', { field: 'recordings' }),
      correction('req-fix-00004', { source: undefined }),
      correction('req-fix-00005', { reason: undefined }),
      correction('req-fix-00006', { expectedVersion: undefined }),
      correction('req-fix-00007', { verification: 'verified' }),
      correction('req-fix-00012', { field: 'work-mbid', value: 'no-es-un-mbid' }),
    ];
    for (const body of invalid) {
      const response = await call('PATCH', '/api/admin/works/wrk_1', { body });
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    const year = await call('PATCH', '/api/admin/works/wrk_1', {
      body: correction('req-fix-00008', { field: 'year', value: '91' }),
    });
    expect(year.status).toBe(400);
    expect(year.body.error.code).toBe('INVALID_REQUEST');
    const missing = await call('PATCH', '/api/admin/works/wrk_9', {
      body: correction('req-fix-00009'),
    });
    expect(missing.status).toBe(404);
  });

  it('revalida la fecha programada sin tocar entrada, día ni vetos', async () => {
    const { call, service, db } = setup({ works: [work(1)] });
    const entryId = await scheduled(service);
    const before = (pk: string, key: string) => structuredClone(db.items.get(`${pk}|${key}`));
    const entry = before('ENTRY', entryId);
    const day = before('DAY', DATE);
    expect(db.items.get(`TRACK|${DATE}`)).toBeDefined();
    const response = await call('PATCH', '/api/admin/works/wrk_1', {
      body: correction('req-fix-00010', { field: 'genre', value: 'rejected' }),
    });
    expect(response.status).toBe(200);
    // El dato corregido excluye la canción: la proyección futura se retira en la misma orden.
    expect(db.items.get(`TRACK|${DATE}`)).toBeUndefined();
    expect(response.body.publication).toEqual([
      { date: DATE, published: false, pending: expect.arrayContaining(['genero-excluido']) },
    ]);
    expect(db.items.get(`ENTRY|${entryId}`)).toEqual(entry);
    expect(db.items.get(`DAY|${DATE}`)).toEqual(day);
  });

  it('no altera una edición ya visible', async () => {
    const { call, service, db, clock } = setup({ works: [work(1)] });
    await scheduled(service);
    const track = structuredClone(db.items.get(`TRACK|${DATE}`));
    clock.now = new Date(`${DATE}T23:00:00Z`);
    const response = await call('PATCH', '/api/admin/works/wrk_1', {
      body: correction('req-fix-00011', { field: 'genre', value: 'rejected' }),
    });
    expect(response.status).toBe(200);
    expect(db.items.get(`TRACK|${DATE}`)).toEqual(track);
    expect(response.body.publication).toEqual([]);
  });
});

describe('POST /works/{id}/enrich', () => {
  async function provisional() {
    const context = setup({ fault: { artist: true } });
    const created = await context.call('POST', '/api/admin/works', {
      body: cmd('req-enr-00001', CREATE),
    });
    context.faults.current = {};
    return { ...context, work: created.body.data.work as Work };
  }
  const enrich = (requestId: string, expectedVersion: number, extra = {}) =>
    cmd(requestId, { expectedVersion, reason: 'enriquecer', ...extra });

  it('completa una obra provisional con las fuentes canónicas y audita', async () => {
    const { call, work, events, calls } = await provisional();
    const response = await call('POST', `/api/admin/works/${work.id}/enrich`, {
      body: enrich('req-enr-00002', 1),
    });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      outcome: 'updated',
      work: { id: work.id, identity: 'linked', version: 2 },
      failures: [],
    });
    expect(response.body.data.changes).toEqual(expect.arrayContaining(['identity', 'mbWorkId']));
    expect(events().at(-1)).toMatchObject({
      action: 'work-enriched',
      workId: work.id,
      principal: USER_ARN,
      before: { version: 1 },
      after: { version: 2 },
    });
    // Solo título y artista de la obra: el cliente no elige proveedores ni URLs.
    expect(calls.at(-1)).toMatchObject({ title: 'Faro Azul', artist: 'Los Inventados' });
    const replay = await call('POST', `/api/admin/works/${work.id}/enrich`, {
      body: enrich('req-enr-00002', 1),
    });
    expect(replay.body).toEqual({ ...response.body, replayed: true });
    expect(calls).toHaveLength(2);
  });

  it('dryRun devuelve los cambios propuestos sin escribir', async () => {
    const { call, work, items } = await provisional();
    const response = await call('POST', `/api/admin/works/${work.id}/enrich`, {
      body: enrich('req-enr-00003', 1, { dryRun: true }),
    });
    expect(response.status).toBe(200);
    expect(response.body.data.changes).toContain('identity');
    expect(items('WORK')[0]?.version).toBe(1);
  });

  it('una versión obsoleta se rechaza antes de consultar proveedores', async () => {
    const { call, work, calls } = await provisional();
    const response = await call('POST', `/api/admin/works/${work.id}/enrich`, {
      body: enrich('req-enr-00004', 7),
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('VERSION_CONFLICT');
    expect(calls).toHaveLength(1);
  });

  it('un fallo de MusicBrainz es 502 y no escribe nada', async () => {
    const { call, work, faults, items } = await provisional();
    faults.current = { artist: true };
    const response = await call('POST', `/api/admin/works/${work.id}/enrich`, {
      body: enrich('req-enr-00005', 1),
    });
    expect(response.status).toBe(502);
    expect(response.body.error.code).toBe('PROVIDER_UNAVAILABLE');
    expect(items('WORK')[0]?.version).toBe(1);
    expect(items('REQ')).toHaveLength(1);
  });

  it('un fallo complementario no bloquea ni rebaja lo guardado', async () => {
    const { call, work, faults } = await provisional();
    faults.current = { wikidata: true };
    const response = await call('POST', `/api/admin/works/${work.id}/enrich`, {
      body: enrich('req-enr-00006', 1),
    });
    expect(response.status).toBe(200);
    expect(response.body.data.failures).toEqual([{ source: 'wikidata', step: expect.any(String) }]);
  });

  it('un paso secundario de MusicBrainz degrada sin 502', async () => {
    const { call, work, faults } = await provisional();
    faults.extra = [{ source: 'musicbrainz', step: 'work genres', error: 'timeout' }];
    const response = await call('POST', `/api/admin/works/${work.id}/enrich`, {
      body: enrich('req-enr-00013', 1),
    });
    expect(response.status).toBe(200);
    expect(response.body.data.failures).toEqual([{ source: 'musicbrainz', step: 'work genres' }]);
    faults.extra = [{ source: 'musicbrainz', step: 'recording search', error: 'timeout' }];
    const identity = await call('POST', `/api/admin/works/${work.id}/enrich`, {
      body: enrich('req-enr-00014', response.body.data.work.version),
    });
    expect(identity.status).toBe(502);
  });

  it('condiciona el guardián de la obra contra asignaciones concurrentes', async () => {
    const { call, service, db } = setup({ works: [work(1)] });
    await scheduled(service);
    const send = db.client.send.bind(db.client);
    const transactions: { TransactItems?: Record<string, { Key?: { pk: string } }>[] }[] = [];
    db.client.send = (async (command: { input: (typeof transactions)[number] }) => {
      if (command.constructor.name === 'TransactWriteCommand') transactions.push(command.input);
      return send(command as never);
    }) as typeof db.client.send;
    const response = await call('PATCH', '/api/admin/works/wrk_1', {
      body: cmd('req-fix-00013', {
        expectedVersion: 1,
        field: 'album',
        value: 'Disco Corregido',
        source: 'librillo',
      }),
    });
    expect(response.status).toBe(200);
    const checks = transactions
      .at(-1)!
      .TransactItems!.flatMap((item) =>
        item.ConditionCheck?.Key ? [item.ConditionCheck.Key] : [],
      );
    expect(checks).toContainEqual({ pk: 'WORKREF', date: 'wrk_1' });
  });

  it('no pisa una modificación concurrente durante la consulta', async () => {
    const { call, work, db, duringResolve } = await provisional();
    duringResolve(() => {
      const item = db.items.get(`WORK|${work.id}`)!;
      const data = item.data as Work;
      data.title = { ...data.title, value: 'Cambio concurrente' };
      data.version = 2;
      item.version = 2;
    });
    const response = await call('POST', `/api/admin/works/${work.id}/enrich`, {
      body: enrich('req-enr-00007', 1),
    });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('VERSION_CONFLICT');
    const stored = db.items.get(`WORK|${work.id}`)!;
    expect((stored.data as Work).title.value).toBe('Cambio concurrente');
    expect(stored.version).toBe(2);
  });

  it('respeta las correcciones manuales', async () => {
    const { call, work } = await provisional();
    await call('POST', `/api/admin/works/${work.id}/enrich`, { body: enrich('req-enr-00008', 1) });
    const fixed = await call('PATCH', `/api/admin/works/${work.id}`, {
      body: cmd('req-enr-00009', {
        expectedVersion: 2,
        field: 'album',
        value: 'Edición Corregida',
        source: 'librillo',
      }),
    });
    expect(fixed.status).toBe(200);
    const again = await call('POST', `/api/admin/works/${work.id}/enrich`, {
      body: enrich('req-enr-00010', 3),
    });
    expect(again.status).toBe(200);
    const result = again.body.data.work as Work;
    const recording = result.recordings.find((r) => r.id === result.preferredRecordingId);
    expect(recording?.album).toMatchObject({
      value: 'Edición Corregida',
      reference: 'correct: librillo',
    });
  });

  it('no aprueba, asigna, desfija ni levanta vetos', async () => {
    const context = setup({ works: [work(1, { identity: 'provisional' })] });
    const { call, service, db } = context;
    const entryId = await scheduled(service);
    const dayVersion = db.items.get(`DAY|${DATE}`)!.version as number;
    await service.setPinned(DATE, true, { reason: 'fijada' }, { expectedVersion: dayVersion });
    await service.setVeto('artist', 'art_1', true, { reason: 'veto vigente' });
    const snapshot = (pk: string) =>
      [...db.items.values()].filter((item) => item.pk === pk).map((i) => structuredClone(i));
    const before = ['ENTRY', 'DAY', 'VETO', 'CLAIM'].map(snapshot);
    const response = await call('POST', '/api/admin/works/wrk_1/enrich', {
      body: enrich('req-enr-00011', 1),
    });
    // La obra sintética no está en las fuentes: el resultado sería otra obra y no se guarda.
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('RULE_VIOLATION');
    expect(['ENTRY', 'DAY', 'VETO', 'CLAIM'].map(snapshot)).toEqual(before);
    expect(entryId).toMatch(/^ent_/);
  });

  it('rechaza proveedores o URLs elegidos por el cliente', async () => {
    const { call, work, calls } = await provisional();
    for (const extra of [{ provider: 'spotify' }, { url: 'https://example.com' }]) {
      const response = await call('POST', `/api/admin/works/${work.id}/enrich`, {
        body: enrich('req-enr-00012', 1, extra),
      });
      expect(response.status).toBe(400);
    }
    expect(calls).toHaveLength(1);
  });
});

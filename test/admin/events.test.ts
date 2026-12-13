import { describe, expect, it } from 'vitest';
import type {
  AdminEphemerides,
  EphemerisFilter,
  ManualEphemerisInput,
} from '../../src/admin/events-routes.ts';
import { ADMIN_ROUTE_KEYS } from '../../src/admin/route-table.ts';
import { PUBLIC_ROUTE_KEYS } from '../../src/api/route-table.ts';
import type { Command, Outcome } from '../../src/editorial/service.ts';
import { EditorialError } from '../../src/editorial/service.ts';
import { world } from '../support/editorial.ts';
import { ACCOUNT, adminClient, USER_ARN } from './support.ts';

const ID = 'eph_aaaaaaaaaaaaaaaa';
const RECORD = {
  id: ID,
  kind: 'death',
  month: 3,
  day: 10,
  year: 1997,
  precision: 'day',
  recurrence: 'annual',
  status: 'pending',
  version: 2,
};

const ADD = {
  requestId: 'req-eph-0001',
  reason: 'Fallecimiento confirmado por el sello',
  kind: 'death',
  label: 'Fallecimiento de un artista del núcleo',
  artistId: 'art_aaaaaaaaaaaa',
  month: 3,
  day: 10,
  year: 2027,
  precision: 'day',
  recurrence: 'annual',
  priority: { level: 'P0', year: 2027 },
  artistIds: ['art_aaaaaaaaaaaa'],
  sources: [
    { provider: 'official', reference: 'https://example.org/comunicado', publisher: 'Sello' },
  ],
};

type Call = { method: string; args: unknown[] };

function outcomeOf(command: Command, value: unknown = RECORD): Outcome<unknown> {
  return {
    data: value,
    warnings: [],
    requestId: command.requestId ?? '',
    dryRun: command.dryRun ?? false,
    replayed: false,
    ...(command.dryRun ? {} : { eventId: 'evt_1' }),
  };
}

/** Casos de uso falsos: registran lo que la ruta les entrega y devuelven un resultado fijo. */
function fakeEphemerides(fail?: () => Promise<never>) {
  const calls: Call[] = [];
  const record =
    (method: string, value?: unknown) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      if (fail) return fail();
      const command = args.find(
        (arg): arg is Command => typeof arg === 'object' && arg !== null && 'principal' in arg,
      );
      return Promise.resolve(command ? outcomeOf(command, value) : value);
    };
  const ephemerides: AdminEphemerides = {
    list: record('list', [RECORD]) as AdminEphemerides['list'],
    get: ((id: string) => {
      calls.push({ method: 'get', args: [id] });
      return Promise.resolve(id === ID ? { ...RECORD, sources: [], history: [] } : null);
    }) as AdminEphemerides['get'],
    register: record('register') as AdminEphemerides['register'],
    update: record('update') as AdminEphemerides['update'],
    verify: record('verify') as AdminEphemerides['verify'],
    reject: record('reject') as AdminEphemerides['reject'],
    reopen: record('reopen') as AdminEphemerides['reopen'],
    reverify: record('reverify') as AdminEphemerides['reverify'],
    collectionStatus: record('collectionStatus', {
      month: '2027-01',
      completed: false,
    }) as AdminEphemerides['collectionStatus'],
    reservations: record('reservations', []) as AdminEphemerides['reservations'],
    reserve: record('reserve', {
      date: '2027-03-10',
      status: 'reserved',
    }) as AdminEphemerides['reserve'],
    release: record('release', {
      date: '2027-03-10',
      status: 'open',
    }) as AdminEphemerides['release'],
  };
  return { ephemerides, calls };
}

function setup({ active = true, fail }: { active?: boolean; fail?: () => Promise<never> } = {}) {
  const w = world([]);
  const fake = fakeEphemerides(fail);
  const client = adminClient({
    service: w.service,
    ephemerides: fake.ephemerides,
    modelActive: () => Promise.resolve(active),
  });
  return { ...fake, ...client };
}

const COMMAND = (requestId: string, reason: string) => ({
  requestId,
  actor: 'mati',
  principal: USER_ARN,
  reason,
});

describe('API admin: rutas de efemérides', () => {
  it('están declaradas en la tabla de la API protegida (API Gateway e IAM las toman solas)', () => {
    for (const key of [
      'GET /api/admin/events',
      'POST /api/admin/events',
      'GET /api/admin/events/collection',
      'GET /api/admin/events/{id}',
      'PATCH /api/admin/events/{id}',
      'POST /api/admin/events/{id}/verify',
      'POST /api/admin/events/{id}/reject',
      'POST /api/admin/events/{id}/reverify',
      'GET /api/admin/reservations',
      'PUT /api/admin/days/{date}/reservation',
      'DELETE /api/admin/days/{date}/reservation',
    ]) {
      expect(ADMIN_ROUTE_KEYS).toContain(key);
    }
  });

  it('la API pública no expone efemérides, reservas ni planificación', () => {
    for (const key of PUBLIC_ROUTE_KEYS) {
      expect(key).not.toMatch(/events|ephemer|reserv|calendar|days|admin/);
    }
  });

  it('exige IAM de la cuenta en lecturas y escrituras, sin tocar los casos de uso', async () => {
    const { call, calls } = setup();
    const requests: [string, string, unknown?][] = [
      ['GET', '/api/admin/events'],
      ['GET', `/api/admin/events/${ID}`],
      ['GET', '/api/admin/events/collection'],
      ['GET', '/api/admin/reservations', undefined],
      ['POST', '/api/admin/events', ADD],
      [
        'POST',
        `/api/admin/events/${ID}/verify`,
        { requestId: 'req-eph-0002', reason: 'Fuente oficial', expectedVersion: 2 },
      ],
    ];
    for (const [method, path, body] of requests) {
      for (const iam of [null, { accountId: '111111111111', userArn: USER_ARN }]) {
        const query = path.endsWith('reservations')
          ? { from: '2027-03-01', to: '2027-03-31' }
          : undefined;
        const response = await call(method, path, {
          iam,
          ...(body !== undefined && { body }),
          ...(query && { query }),
        });
        expect(response.status, `${method} ${path}`).toBe(403);
      }
    }
    expect(calls).toEqual([]);
  });

  it('sin casos de uso de efemérides configurados responde 501', async () => {
    const w = world([]);
    const { call } = adminClient({ service: w.service });
    expect((await call('GET', '/api/admin/events')).status).toBe(501);
    expect((await call('POST', '/api/admin/events', { body: ADD })).status).toBe(501);
  });
});

describe('GET /api/admin/events', () => {
  it('filtra por fecha, tipo, prioridad, estado y entidades', async () => {
    const { call, calls } = setup();
    const response = await call('GET', '/api/admin/events', {
      query: {
        from: '2027-03-01',
        to: '2027-05-30',
        kind: 'death',
        priority: 'P1',
        status: 'verified',
        artistId: 'art_aaaaaaaaaaaa',
        workId: 'wrk_aaaaaaaaaaaa',
      },
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ data: [RECORD], evaluation: null, eventId: null });
    const filter: EphemerisFilter = {
      range: { from: '2027-03-01', to: '2027-05-30' },
      kind: 'death',
      priority: 'P1',
      status: 'verified',
      artistId: 'art_aaaaaaaaaaaa',
      workId: 'wrk_aaaaaaaaaaaa',
    };
    expect(calls).toEqual([{ method: 'list', args: [filter] }]);
  });

  it('sin filtros lista todo; un rango debe ser completo y de 92 días como máximo', async () => {
    const { call, calls } = setup();
    expect((await call('GET', '/api/admin/events')).status).toBe(200);
    expect(calls[0]).toEqual({ method: 'list', args: [{}] });
    const invalid: Record<string, string>[] = [
      { from: '2027-03-01' },
      { to: '2027-03-01' },
      { from: '2027-03-10', to: '2027-03-01' },
      { from: '2027-01-01', to: '2027-04-03' },
      { from: '2027-02-30', to: '2027-03-01' },
      { kind: 'birthday' },
      { priority: 'P4' },
      { status: 'used' },
      { artistId: 'Soda Stereo' },
      { workId: 'art_aaaaaaaaaaaa' },
      { limit: '10' },
    ];
    for (const query of invalid) {
      const response = await call('GET', '/api/admin/events', { query });
      expect(response.status, JSON.stringify(query)).toBe(400);
      expect(response.body.error.code).toBe('INVALID_QUERY_PARAMETER');
    }
    expect(calls).toHaveLength(1);
  });
});

describe('GET /api/admin/events/{id}', () => {
  it('devuelve el registro con fuentes, evidencia e historial', async () => {
    const { call } = setup();
    const response = await call('GET', `/api/admin/events/${ID}`);
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ id: ID, sources: [], history: [] });
  });

  it('404 si no existe y 400 si el identificador no es de una efeméride', async () => {
    const { call } = setup();
    expect((await call('GET', '/api/admin/events/eph_bbbbbbbbbbbbbbbb')).status).toBe(404);
    for (const id of [
      'ent_aaaaaaaaaaaaaaaa',
      'eph_',
      'eph_aaaaaaaaaaaaaaa%23',
      'eph_aaaaaaaaaaaa',
    ]) {
      const response = await call('GET', `/api/admin/events/${id}`);
      expect(response.status, id).toBe(400);
      expect(response.body.error.code).toBe('INVALID_PATH_PARAMETER');
    }
  });

  it('collection es una ruta propia, no un identificador', async () => {
    const { call, calls } = setup();
    const response = await call('GET', '/api/admin/events/collection');
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ month: '2027-01', completed: false });
    expect(calls).toEqual([{ method: 'collectionStatus', args: [] }]);
  });
});

describe('POST /api/admin/events (registro manual)', () => {
  it('registra con el principal IAM real, el motivo y las fuentes; responde 201 con eventId', async () => {
    const { call, calls } = setup();
    const response = await call('POST', '/api/admin/events', {
      body: { ...ADD, workIds: ['wrk_aaaaaaaaaaaa'], mourning: true },
    });
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ data: RECORD, eventId: 'evt_1', replayed: false });
    const input: ManualEphemerisInput = {
      kind: 'death',
      label: 'Fallecimiento de un artista del núcleo',
      subject: { artistId: 'art_aaaaaaaaaaaa' },
      month: 3,
      day: 10,
      year: 2027,
      precision: 'day',
      recurrence: 'annual',
      priority: { level: 'P0', year: 2027 },
      artistIds: ['art_aaaaaaaaaaaa'],
      workIds: ['wrk_aaaaaaaaaaaa'],
      sources: [
        { provider: 'official', reference: 'https://example.org/comunicado', publisher: 'Sello' },
      ],
      mourning: true,
    };
    expect(calls).toEqual([
      { method: 'register', args: [input, COMMAND('req-eph-0001', ADD.reason)] },
    ]);
  });

  it('el ensayo responde 200, sin eventId, aun sin modelo editorial activo', async () => {
    const { call, calls } = setup({ active: false });
    const response = await call('POST', '/api/admin/events', { body: { ...ADD, dryRun: true } });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ dryRun: true, eventId: null });
    expect((calls[0]?.args[1] as Command).dryRun).toBe(true);
  });

  it('sin modelo editorial activo rechaza la escritura real', async () => {
    const { call, calls } = setup({ active: false });
    const response = await call('POST', '/api/admin/events', { body: ADD });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('EDITORIAL_MODEL_INACTIVE');
    expect(calls).toEqual([]);
  });

  it('valida el cuerpo de forma estricta antes de llegar al dominio', async () => {
    const { call, calls } = setup();
    const source = ADD.sources[0]!;
    const invalid: Record<string, unknown>[] = [
      { ...ADD, requestId: undefined },
      { ...ADD, reason: undefined },
      { ...ADD, reason: '  ' },
      { ...ADD, kind: 'birthday' },
      { ...ADD, priority: 'P0' },
      { ...ADD, priority: { level: 'P5', year: 2027 } },
      { ...ADD, priority: { level: 'P0' } },
      { ...ADD, priority: { level: 'P0', year: 2027, rule: 'x' } },
      { ...ADD, artistId: undefined },
      { ...ADD, kind: 'music-event', artistId: undefined },
      { ...ADD, releaseGroupMbid: 'no-es-un-mbid' },
      { ...ADD, wikidata: 'Soda' },
      { ...ADD, status: 'verified' },
      { ...ADD, verifiedAt: '2027-01-01T00:00:00Z' },
      { ...ADD, precision: 'week' },
      { ...ADD, recurrence: 'weekly' },
      { ...ADD, month: 13 },
      { ...ADD, month: 2, day: 30 },
      { ...ADD, month: 4, day: 31 },
      { ...ADD, day: undefined },
      { ...ADD, precision: 'month' },
      { ...ADD, precision: 'year', day: undefined },
      { ...ADD, precision: 'year', month: undefined, day: undefined, year: undefined },
      { ...ADD, recurrence: 'once', year: undefined },
      { ...ADD, year: 999 },
      { ...ADD, label: undefined },
      { ...ADD, label: 'x'.repeat(201) },
      { ...ADD, artistIds: ['Charly García'] },
      { ...ADD, artistIds: ['art_aaaaaaaaaaaa', 'art_aaaaaaaaaaaa'] },
      { ...ADD, workIds: ['art_aaaaaaaaaaaa'] },
      { ...ADD, sources: [] },
      { ...ADD, sources: 'https://example.org' },
      { ...ADD, sources: [{ ...source, reference: 'http://example.org/x' }] },
      { ...ADD, sources: [{ ...source, reference: 'javascript:alert(1)' }] },
      { ...ADD, sources: [{ ...source, reference: 'https://user:pw@example.org/x' }] },
      { ...ADD, sources: [{ ...source, provider: 'social', reference: 'Instagram del artista' }] },
      { ...ADD, sources: [{ ...source, provider: 'tweet' }] },
      { ...ADD, sources: [{ ...source, reference: undefined }] },
      { ...ADD, sources: [{ ...source, retrievedAt: '2027-01-01T00:00:00Z' }] },
      { ...ADD, sources: [{ ...source, extra: 1 }] },
      { ...ADD, sources: [source, source] },
      {
        ...ADD,
        sources: Array.from({ length: 11 }, (_, i) => ({
          ...source,
          reference: `${source.reference}/${i}`,
        })),
      },
      { ...ADD, actor: 'system' },
      { ...ADD, principal: `arn:aws:iam::${ACCOUNT}:user/otro` },
      { ...ADD, extra: true },
    ];
    for (const body of invalid) {
      const response = await call('POST', '/api/admin/events', { body });
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.body.error.code).toBe('INVALID_BODY');
    }
    expect(calls).toEqual([]);
  });

  it('las fechas manuales se identifican con un slug y no con el catálogo', async () => {
    const { call, calls } = setup();
    const manual = {
      requestId: 'req-eph-0002',
      reason: 'Fecha argentina',
      kind: 'argentine-date',
      label: 'Día Nacional del Rock',
      slug: 'dia-nacional-del-rock',
      month: 5,
      day: 22,
      precision: 'day',
      recurrence: 'annual',
      sources: [{ provider: 'reference', reference: 'https://example.org/ley' }],
    };
    expect((await call('POST', '/api/admin/events', { body: manual })).status).toBe(201);
    expect(calls[0]?.args[0]).toMatchObject({ subject: { slug: 'dia-nacional-del-rock' } });
    for (const body of [
      { ...manual, slug: undefined },
      { ...manual, slug: 'Con Espacios' },
      { ...manual, recurrence: 'once' },
    ]) {
      const response = await call('POST', '/api/admin/events', { body });
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(calls).toHaveLength(1);
  });

  it('admite precisión de mes o de año sin inventar el día, y el 29 de febrero', async () => {
    const { call, calls } = setup();
    const bodies = [
      { ...ADD, precision: 'month', day: undefined },
      { ...ADD, precision: 'year', month: undefined, day: undefined },
      { ...ADD, month: 2, day: 29, year: 1996 },
    ];
    for (const body of bodies) {
      const response = await call('POST', '/api/admin/events', { body });
      expect(response.status, JSON.stringify(body)).toBe(201);
    }
    const inputs = calls.map((item) => item.args[0] as ManualEphemerisInput);
    expect(inputs[0]).not.toHaveProperty('day');
    expect(inputs[1]).not.toHaveProperty('month');
    expect(inputs[1]).not.toHaveProperty('day');
    expect(inputs[2]).toMatchObject({ month: 2, day: 29 });
  });

  it('nunca pide ni crea una extraordinaria: el registro solo llega al caso de uso de efemérides', async () => {
    const { call, calls } = setup();
    await call('POST', '/api/admin/events', { body: ADD });
    expect(calls.map((item) => item.method)).toEqual(['register']);
  });
});

describe('PATCH /api/admin/events/{id}', () => {
  it('corrige con versión esperada y motivo; la prioridad se corrige sola', async () => {
    const { call, calls } = setup();
    const correct = await call('PATCH', `/api/admin/events/${ID}`, {
      body: {
        requestId: 'req-eph-0003',
        reason: 'Corrijo la fecha',
        expectedVersion: 2,
        date: { month: 3, day: 11, year: 1997, precision: 'day' },
        addSources: ADD.sources,
      },
    });
    expect(correct.status).toBe(200);
    const prioritize = await call('PATCH', `/api/admin/events/${ID}`, {
      body: {
        requestId: 'req-eph-0013',
        reason: 'Es del núcleo',
        expectedVersion: 3,
        priority: { level: 'P1', year: 2027 },
      },
    });
    expect(prioritize.status).toBe(200);
    expect(calls).toEqual([
      {
        method: 'update',
        args: [
          ID,
          {
            date: { month: 3, day: 11, year: 1997, precision: 'day' },
            addSources: ADD.sources,
          },
          2,
          COMMAND('req-eph-0003', 'Corrijo la fecha'),
        ],
      },
      {
        method: 'update',
        args: [
          ID,
          { priority: { level: 'P1', year: 2027 } },
          3,
          COMMAND('req-eph-0013', 'Es del núcleo'),
        ],
      },
    ]);
  });

  it('exige versión esperada, al menos un cambio y no deja tocar estado, fecha ni tipo', async () => {
    const { call, calls } = setup();
    const base = { requestId: 'req-eph-0004', reason: 'Corrección', expectedVersion: 2 };
    for (const body of [
      { ...base, expectedVersion: undefined, label: 'Otro' },
      base,
      { ...base, status: 'verified' },
      { ...base, month: 4 },
      { ...base, kind: 'birth' },
      { ...base, artistId: 'art_bbbbbbbbbbbb' },
      { ...base, sources: ADD.sources },
      { ...base, priority: { level: 'P9', year: 2027 } },
      { ...base, date: { month: 2, day: 30, precision: 'day' } },
      { ...base, date: { month: 3, precision: 'week' } },
      { ...base, label: 'Otro', priority: { level: 'P1', year: 2027 } },
    ]) {
      const response = await call('PATCH', `/api/admin/events/${ID}`, { body });
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(calls).toEqual([]);
  });
});

describe('Decisiones: verify, reject y reverify', () => {
  const body = {
    requestId: 'req-eph-0005',
    reason: 'Dos fuentes independientes',
    expectedVersion: 2,
  };

  it('las decisiones pasan versión, motivo y principal; la evidencia sale de las fuentes', async () => {
    const { call, calls } = setup();
    expect((await call('POST', `/api/admin/events/${ID}/verify`, { body })).status).toBe(200);
    const free = await call('POST', `/api/admin/events/${ID}/verify`, {
      body: { ...body, evidence: 'texto libre' },
    });
    expect(free.status).toBe(400);
    expect((await call('POST', `/api/admin/events/${ID}/reject`, { body })).status).toBe(200);
    expect((await call('POST', `/api/admin/events/${ID}/reopen`, { body })).status).toBe(200);
    expect(
      (await call('POST', `/api/admin/events/${ID}/reverify`, { body: { ...body, dryRun: true } }))
        .status,
    ).toBe(200);
    const command = COMMAND('req-eph-0005', body.reason);
    expect(calls).toEqual([
      { method: 'verify', args: [ID, { expectedVersion: 2 }, command] },
      { method: 'reject', args: [ID, { expectedVersion: 2 }, command] },
      { method: 'reopen', args: [ID, { expectedVersion: 2 }, command] },
      { method: 'reverify', args: [ID, { expectedVersion: 2 }, { ...command, dryRun: true }] },
    ]);
  });

  it('el motivo y la versión son obligatorios en las tres', async () => {
    const { call, calls } = setup();
    for (const action of ['verify', 'reject', 'reopen', 'reverify']) {
      for (const invalid of [
        { ...body, reason: undefined },
        { ...body, expectedVersion: undefined },
        { ...body, expectedVersion: -1 },
        { ...body, status: 'verified' },
      ]) {
        const response = await call('POST', `/api/admin/events/${ID}/${action}`, { body: invalid });
        expect(response.status, `${action} ${JSON.stringify(invalid)}`).toBe(400);
      }
    }
    expect(calls).toEqual([]);
  });

  it('traduce los errores del dominio con el contrato de la API', async () => {
    const cases: [EditorialError, number, string][] = [
      [new EditorialError('VERSION_CONFLICT', 'Cambió mientras tanto'), 409, 'VERSION_CONFLICT'],
      [new EditorialError('REQUEST_REUSED', 'Otro cuerpo'), 409, 'REQUEST_REUSED'],
      [new EditorialError('NOT_FOUND', 'Efeméride'), 404, 'NOT_FOUND'],
      [new EditorialError('RULE_VIOLATION', 'Evidencia insuficiente'), 422, 'RULE_VIOLATION'],
      [
        new EditorialError('PROVIDER_UNAVAILABLE', 'Wikidata no respondió'),
        502,
        'PROVIDER_UNAVAILABLE',
      ],
    ];
    for (const [error, status, code] of cases) {
      const { call } = setup({ fail: () => Promise.reject(error) });
      const response = await call('POST', `/api/admin/events/${ID}/verify`, { body });
      expect(response.status).toBe(status);
      expect(response.body.error).toEqual({ code, message: error.message, requestId: 'apigw-1' });
    }
  });

  it('una repetición idempotente devuelve el resultado original marcado como replayed', async () => {
    const replayed = (command: Command) =>
      Promise.resolve({ ...outcomeOf(command), replayed: true });
    const { call, ephemerides } = setup();
    ephemerides.verify = (_id, _input, command) => replayed(command);
    const response = await call('POST', `/api/admin/events/${ID}/verify`, { body });
    expect(response.body).toMatchObject({ replayed: true, eventId: 'evt_1' });
  });
});

describe('Reservas de fecha por efeméride', () => {
  const reserve = {
    requestId: 'req-res-0001',
    reason: 'Aniversario 30 de un disco del núcleo',
    ephemerisId: ID,
    expectedVersion: 4,
  };

  it('GET /reservations exige un rango acotado', async () => {
    const { call, calls } = setup();
    const ok = await call('GET', '/api/admin/reservations', {
      query: { from: '2027-03-01', to: '2027-05-31' },
    });
    expect(ok.status).toBe(200);
    expect(calls).toEqual([
      { method: 'reservations', args: [{ from: '2027-03-01', to: '2027-05-31' }] },
    ]);
    for (const query of [
      undefined,
      { from: '2027-03-01' },
      { from: '2027-01-01', to: '2027-04-03' },
      { from: '2027-03-01', to: '2027-03-31', status: 'reserved' },
    ] as (Record<string, string> | undefined)[]) {
      const response = await call('GET', '/api/admin/reservations', query ? { query } : {});
      expect(response.status, JSON.stringify(query)).toBe(400);
    }
  });

  it('PUT reserva la fecha con la efeméride y la versión del día', async () => {
    const { call, calls } = setup();
    const response = await call('PUT', '/api/admin/days/2027-03-10/reservation', { body: reserve });
    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        method: 'reserve',
        args: ['2027-03-10', ID, { expectedVersion: 4 }, COMMAND('req-res-0001', reserve.reason)],
      },
    ]);
  });

  it('DELETE libera con la versión del día y, opcionalmente, la efeméride esperada', async () => {
    const { call, calls } = setup();
    const response = await call('DELETE', '/api/admin/days/2027-03-10/reservation', {
      body: {
        requestId: 'req-res-0002',
        reason: 'La efeméride no se usa',
        expectedVersion: 5,
        expectedEphemerisId: ID,
      },
    });
    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        method: 'release',
        args: [
          '2027-03-10',
          { expectedVersion: 5, expectedEphemerisId: ID },
          COMMAND('req-res-0002', 'La efeméride no se usa'),
        ],
      },
    ]);
  });

  it('valida fecha, efeméride, versión y motivo; no acepta canción ni excepción en la reserva', async () => {
    const { call, calls } = setup();
    const invalid: [string, string, Record<string, unknown>][] = [
      ['PUT', '/api/admin/days/2027-02-30/reservation', reserve],
      ['PUT', '/api/admin/days/2027-03-10/reservation', { ...reserve, ephemerisId: undefined }],
      ['PUT', '/api/admin/days/2027-03-10/reservation', { ...reserve, ephemerisId: 'ent_1' }],
      ['PUT', '/api/admin/days/2027-03-10/reservation', { ...reserve, reason: undefined }],
      ['PUT', '/api/admin/days/2027-03-10/reservation', { ...reserve, expectedVersion: undefined }],
      ['PUT', '/api/admin/days/2027-03-10/reservation', { ...reserve, entryId: 'ent_1' }],
      ['PUT', '/api/admin/days/2027-03-10/reservation', { ...reserve, override: true }],
      [
        'PUT',
        '/api/admin/days/2027-03-10/reservation',
        { ...reserve, exception: { kind: 'E-1', reason: 'x', ephemerisId: ID } },
      ],
      [
        'DELETE',
        '/api/admin/days/2027-03-10/reservation',
        { ...reserve, expectedEphemerisId: 'x' },
      ],
    ];
    for (const [method, path, body] of invalid) {
      const response = await call(method, path, { body });
      expect(response.status, `${method} ${path} ${JSON.stringify(body)}`).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it('una fecha protegida, fijada o visible se informa con el código del dominio', async () => {
    const cases: [EditorialError, number, string][] = [
      [new EditorialError('PROTECTED', 'Semana cerrada'), 423, 'PROTECTED'],
      [new EditorialError('PINNED', 'Fijada'), 423, 'PINNED'],
      [new EditorialError('ALREADY_VISIBLE', 'Visible'), 410, 'ALREADY_VISIBLE'],
      [new EditorialError('DATE_TAKEN', 'Ya tiene canción aprobada'), 409, 'ALREADY_USED'],
    ];
    for (const [error, status, code] of cases) {
      const { call } = setup({ fail: () => Promise.reject(error) });
      const response = await call('PUT', '/api/admin/days/2027-03-10/reservation', {
        body: reserve,
      });
      expect(response.status).toBe(status);
      expect(response.body.error.code).toBe(code);
    }
  });
});

describe('Excepciones E-1 y E-2 en la asignación', () => {
  it('E-1 y E-2 sin ephemerisId se rechazan antes del dominio; E-3 no lo necesita', async () => {
    const w = world([]);
    const { call } = adminClient({ service: w.service });
    const base = {
      requestId: 'req-asg-0001',
      reason: 'Asignación',
      expectedVersion: 0,
      entryId: 'ent_1',
    };
    for (const kind of ['E-1', 'E-2']) {
      const response = await call('PUT', '/api/admin/days/2027-03-10', {
        body: { ...base, exception: { kind, reason: 'Aniversario' } },
      });
      expect(response.status, kind).toBe(400);
      expect(response.body.error.message).toMatch(/ephemerisId/);
    }
    const invalidId = await call('PUT', '/api/admin/days/2027-03-10', {
      body: { ...base, exception: { kind: 'E-1', reason: 'x', ephemerisId: 'ent_1' } },
    });
    expect(invalidId.status).toBe(400);
    // Con referencia válida (E-1) o sin necesitarla (E-3) la validación deja pasar al dominio.
    for (const exception of [
      { kind: 'E-1', reason: 'Aniversario', ephemerisId: 'eph_aaaaaaaaaaaaaaaa' },
      { kind: 'E-3', reason: 'Decisión de Mati' },
    ]) {
      const response = await call('PUT', '/api/admin/days/2027-03-10', {
        body: { ...base, exception },
      });
      expect(response.body.error?.code, exception.kind).not.toBe('INVALID_BODY');
    }
  });
});

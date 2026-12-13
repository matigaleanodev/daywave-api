import { describe, expect, it } from 'vitest';
import type { AdminExtras, ExtraRequestInput } from '../../src/admin/routes.ts';
import { ADMIN_ROUTE_KEYS } from '../../src/admin/route-table.ts';
import type { Command, Outcome } from '../../src/editorial/service.ts';
import { EditorialError } from '../../src/editorial/service.ts';
import type { Evaluation } from '../../src/editorial/types.ts';
import { world } from '../support/editorial.ts';
import { ACCOUNT, adminClient, USER_ARN } from './support.ts';

const BODY = {
  requestId: 'req-extra-0001',
  reason: 'Aniversario que Mati quiere marcar',
  date: '2027-03-10',
  publishAt: '2027-03-10T15:00:00Z',
  workId: 'wrk_1',
  notes: { es: 'Nota en español', en: 'Note in English' },
};

const EVALUATION: Evaluation = {
  blocking: [],
  review: [],
  warnings: [],
  exceptionsUsed: [],
  evaluated: [{ rule: 'D-12', outcome: 'pass', code: 'D-12', message: 'Pedido explícito' }],
  rulesVersion: 'policy-1.2',
};

const STORED = {
  pk: 'EXTRA',
  date: '2027-03-10#ext_aaaaaaaaaaaa',
  version: 1,
  id: 'ext_aaaaaaaaaaaa',
  editionDate: '2027-03-10',
  publishAt: '2027-03-10T15:00:00.000Z',
  title: 'Tema extra',
  workId: 'wrk_1',
  request: { reason: 'Aniversario', actor: 'mati', requestId: 'req-extra-0001' },
};

/** Casos de uso falsos: registran lo que la ruta les entrega y devuelven lo pedido. */
function fakeExtras(
  behavior: {
    request?: (input: ExtraRequestInput, command: Command) => Promise<Outcome<unknown>>;
    items?: (typeof STORED)[];
  } = {},
) {
  const calls: { input: ExtraRequestInput; command: Command }[] = [];
  const ranges: unknown[] = [];
  const extras: AdminExtras = {
    request: (input, command) => {
      calls.push({ input, command });
      return (
        behavior.request?.(input, command) ??
        Promise.resolve({
          data: STORED,
          evaluation: EVALUATION,
          warnings: [],
          requestId: command.requestId ?? '',
          dryRun: command.dryRun ?? false,
          replayed: false,
          ...(command.dryRun ? {} : { eventId: 'evt_1' }),
        })
      );
    },
    list: (range) => {
      ranges.push(range);
      return Promise.resolve(behavior.items ?? [STORED]);
    },
    get: (date, id) =>
      Promise.resolve(
        (behavior.items ?? [STORED]).find((item) => item.date === `${date}#${id}`) ?? null,
      ),
  };
  return { extras, calls, ranges };
}

function setup(behavior: Parameters<typeof fakeExtras>[0] = {}, active = true) {
  const w = world([]);
  const fake = fakeExtras(behavior);
  const client = adminClient({
    service: w.service,
    extras: fake.extras,
    modelActive: () => Promise.resolve(active),
    now: () => new Date('2027-03-10T16:00:00Z'),
  });
  return { ...fake, ...client };
}

describe('API admin: rutas de extraordinarias', () => {
  it('están declaradas (y entran solas en API Gateway e IAM)', () => {
    expect(ADMIN_ROUTE_KEYS).toEqual(
      expect.arrayContaining([
        'POST /api/admin/extras',
        'GET /api/admin/extras',
        'GET /api/admin/extras/{date}/{id}',
      ]),
    );
  });
});

describe('POST /api/admin/extras', () => {
  it('sin autorización IAM responde 403 y no llama al caso de uso', async () => {
    const { call, calls } = setup();
    for (const iam of [null, { accountId: '111111111111', userArn: USER_ARN }]) {
      const response = await call('POST', '/api/admin/extras', { body: BODY, iam });
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('FORBIDDEN');
    }
    expect(calls).toEqual([]);
  });

  it('sin motivo responde 400: la solicitud explícita exige un motivo (D-12)', async () => {
    const { call, calls } = setup();
    const withoutReason: Record<string, unknown> = { ...BODY };
    delete withoutReason.reason;
    for (const body of [withoutReason, { ...BODY, reason: '   ' }]) {
      const response = await call('POST', '/api/admin/extras', { body });
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('INVALID_BODY');
    }
    expect(calls).toEqual([]);
  });

  it('valida el cuerpo de forma estricta antes de llegar al dominio', async () => {
    const { call, calls } = setup();
    const invalid = [
      { ...BODY, requestId: undefined },
      { ...BODY, date: '2027-02-30' },
      { ...BODY, publishAt: '2027-03-10 15:00' },
      { ...BODY, publishAt: '2027-03-10T15:00:00-03:00' },
      { ...BODY, publishAt: '2027-02-30T15:00:00Z' },
      { ...BODY, workId: undefined },
      { ...BODY, notes: { es: 'Solo español' } },
      { ...BODY, notes: { en: 'Only English' } },
      { ...BODY, notes: { es: 'Nota', en: '' } },
      { ...BODY, exception: { kind: 'E-9', reason: 'x' } },
      { ...BODY, accept: 'D-3' },
      { ...BODY, number: 42 },
      { ...BODY, actor: 'system' },
      { ...BODY, principal: 'arn:aws:iam::650387442642:user/otro' },
    ];
    for (const body of invalid) {
      const response = await call('POST', '/api/admin/extras', { body });
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.body.error.code).toBe('INVALID_BODY');
    }
    expect(calls).toEqual([]);
  });

  it('crea con el principal IAM real, el motivo y el actor mati; devuelve 201 y eventId', async () => {
    const { call, calls } = setup();
    const response = await call('POST', '/api/admin/extras', {
      body: {
        ...BODY,
        recordingId: 'rec_1',
        ephemerisId: 'eph_1',
        exception: { kind: 'E-3', reason: 'Decisión de Mati', evidence: 'nota' },
        accept: ['D-3-review'],
      },
    });
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      data: { id: 'ext_aaaaaaaaaaaa', editionDate: '2027-03-10' },
      eventId: 'evt_1',
      requestId: 'req-extra-0001',
      dryRun: false,
      replayed: false,
      evaluation: {
        blocking: [],
        review: [],
        warnings: [],
        exceptionsUsed: [],
        rulesVersion: 'policy-1.2',
      },
    });
    expect(response.body.evaluation).not.toHaveProperty('evaluated');
    expect(calls).toEqual([
      {
        input: {
          date: '2027-03-10',
          publishAt: '2027-03-10T15:00:00Z',
          workId: 'wrk_1',
          recordingId: 'rec_1',
          notes: { es: 'Nota en español', en: 'Note in English' },
          ephemerisId: 'eph_1',
          exception: { kind: 'E-3', reason: 'Decisión de Mati', evidence: 'nota' },
          accept: ['D-3-review'],
        },
        command: {
          requestId: 'req-extra-0001',
          actor: 'mati',
          principal: USER_ARN,
          reason: 'Aniversario que Mati quiere marcar',
        },
      },
    ]);
  });

  it('el ensayo (dryRun) responde 200, sin eventId, aun sin modelo editorial activo', async () => {
    const { call, calls } = setup({}, false);
    const response = await call('POST', '/api/admin/extras', { body: { ...BODY, dryRun: true } });
    expect(response.status).toBe(200);
    expect(response.body.eventId).toBeNull();
    expect(response.body.dryRun).toBe(true);
    expect(calls[0]?.command.dryRun).toBe(true);
  });

  it('sin modelo editorial activo rechaza la escritura real', async () => {
    const { call, calls } = setup({}, false);
    const response = await call('POST', '/api/admin/extras', { body: BODY });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('EDITORIAL_MODEL_INACTIVE');
    expect(calls).toEqual([]);
  });

  it('una repetición idempotente devuelve el resultado original marcado como replayed', async () => {
    const { call } = setup({
      request: (_input, command) =>
        Promise.resolve({
          data: STORED,
          evaluation: EVALUATION,
          warnings: [],
          requestId: command.requestId ?? '',
          dryRun: false,
          replayed: true,
          eventId: 'evt_1',
        }),
    });
    const response = await call('POST', '/api/admin/extras', { body: BODY });
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ replayed: true, eventId: 'evt_1' });
  });

  it('traduce los errores del dominio con el contrato de la API', async () => {
    const blocking = {
      ...EVALUATION,
      blocking: [{ rule: 'D-1', outcome: 'block' as const, code: 'D-1', message: 'Obra usada' }],
    };
    const cases: [EditorialError, number, string][] = [
      [new EditorialError('RULE_VIOLATION', 'D-1', blocking), 422, 'RULE_VIOLATION'],
      [new EditorialError('REVIEW_REQUIRED', 'Revisar', blocking), 422, 'RULE_VIOLATION'],
      [new EditorialError('REQUEST_REUSED', 'Otro cuerpo'), 409, 'REQUEST_REUSED'],
      [new EditorialError('VERSION_CONFLICT', 'Contención'), 409, 'VERSION_CONFLICT'],
      [new EditorialError('NOT_FOUND', 'Obra'), 404, 'NOT_FOUND'],
      [new EditorialError('INVALID', 'Fuera de ventana'), 400, 'INVALID_REQUEST'],
    ];
    for (const [error, status, code] of cases) {
      const { call } = setup({ request: () => Promise.reject(error) });
      const response = await call('POST', '/api/admin/extras', { body: BODY });
      expect(response.status).toBe(status);
      expect(response.body.error).toEqual({ code, message: error.message, requestId: 'apigw-1' });
      if (error.evaluation) {
        expect(response.body.evaluation.blocking).toEqual(blocking.blocking);
      }
    }
  });

  it('sin casos de uso de extraordinarias configurados responde 501', async () => {
    const w = world([]);
    const { call } = adminClient({ service: w.service });
    const response = await call('POST', '/api/admin/extras', { body: BODY });
    expect(response.status).toBe(501);
    expect(response.body.error.code).toBe('NOT_IMPLEMENTED');
  });
});

describe('GET /api/admin/extras', () => {
  it('lista también las futuras, con campos internos y su estado de publicación', async () => {
    const future = {
      ...STORED,
      date: '2027-04-01#ext_bbbbbbbbbbbb',
      id: 'ext_bbbbbbbbbbbb',
      editionDate: '2027-04-01',
      publishAt: '2027-04-01T12:00:00.000Z',
    };
    const { call, ranges } = setup({ items: [STORED, future] });
    const response = await call('GET', '/api/admin/extras', { query: { year: '2027' } });
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual([
      { ...STORED, published: true },
      { ...future, published: false },
    ]);
    expect(ranges).toEqual([{ from: '2027-01-01', to: '2027-12-31' }]);
  });

  it('acepta un rango de fechas acotado y rechaza parámetros inválidos', async () => {
    const { call, ranges } = setup();
    expect(
      (await call('GET', '/api/admin/extras', { query: { from: '2027-03-01', to: '2027-03-31' } }))
        .status,
    ).toBe(200);
    expect(ranges.at(-1)).toEqual({ from: '2027-03-01', to: '2027-03-31' });
    const queries: Record<string, string>[] = [
      { year: '27' },
      { from: '2027-03-31', to: '2027-03-01' },
      { from: '2027-03-01' },
      { year: '2027', from: '2027-03-01', to: '2027-03-02' },
      { from: '2027-01-01', to: '2028-06-01' },
      { status: 'all' },
    ];
    for (const query of queries) {
      const response = await call('GET', '/api/admin/extras', { query });
      expect(response.status, JSON.stringify(query)).toBe(400);
      expect(response.body.error.code).toBe('INVALID_QUERY_PARAMETER');
    }
  });

  it('sin filtros lista todas', async () => {
    const { call, ranges } = setup();
    expect((await call('GET', '/api/admin/extras')).status).toBe(200);
    expect(ranges).toEqual([undefined]);
  });
});

describe('GET /api/admin/extras/{date}/{id}', () => {
  it('devuelve la extraordinaria con su estado de publicación', async () => {
    const { call } = setup();
    const response = await call('GET', '/api/admin/extras/2027-03-10/ext_aaaaaaaaaaaa');
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ ...STORED, published: true });
  });

  it('404 si no existe y 400 con parámetros inválidos', async () => {
    const { call } = setup();
    expect((await call('GET', '/api/admin/extras/2027-03-10/ext_zzzzzzzzzzzz')).status).toBe(404);
    expect(
      (await call('GET', '/api/admin/extras/2027-13-10/ext_aaaaaaaaaaaa')).body.error.code,
    ).toBe('INVALID_PATH_PARAMETER');
  });

  it('exige IAM de la cuenta también para leer', async () => {
    const { call } = setup();
    const response = await call('GET', '/api/admin/extras/2027-03-10/ext_aaaaaaaaaaaa', {
      iam: { accountId: ACCOUNT, userArn: 'arn:aws:iam::111111111111:user/x' },
    });
    expect(response.status).toBe(403);
  });
});

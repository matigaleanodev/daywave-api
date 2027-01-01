import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { createApiHandler } from '../../src/api/app.ts';
import type {
  ErrorResponse,
  ExtraListResponse,
  ExtraResponse,
  TrackListResponse,
  TrackResponse,
} from '../../src/api/contracts.ts';
import { encodeExtraCursor, type ExtraProjection, type ExtraSource } from '../../src/api/extras.ts';
import { PUBLIC_ROUTE_KEYS } from '../../src/api/route-table.ts';
import { InMemoryTrackRepository } from '../../src/tracks/in-memory-repository.ts';
import type { DailyTrack } from '../../src/tracks/types.ts';
import { DESCRIPTION } from '../support/music.ts';

const context = { getRemainingTimeInMillis: () => 30_000 } as unknown as Context;
const NOTE_EN = 'An extra note written by hand for the English edition of Daywave today.';

function extra(overrides: Partial<ExtraProjection> = {}): ExtraProjection {
  return {
    date: '2027-03-10',
    id: 'ext_aaaaaaaaaaaa',
    publishAt: '2027-03-10T15:00:00.000Z',
    title: 'Tema extra',
    artist: 'Artista',
    album: 'Álbum',
    releaseYear: 1991,
    description: DESCRIPTION,
    descriptionEn: NOTE_EN,
    ...overrides,
  };
}

/** Fuente en memoria: lo que el repositorio EXTRA entrega, sin filtrar visibilidad. */
function source(items: ExtraProjection[]): ExtraSource & { reads: number } {
  const state = {
    reads: 0,
    list: () => {
      state.reads += 1;
      return Promise.resolve(items.map((item) => ({ ...item })));
    },
    get: (date: string, id: string) => {
      state.reads += 1;
      const found = items.find((item) => item.date === date && item.id === id);
      return Promise.resolve(found ? { ...found } : null);
    },
  };
  return state;
}

function event(path: string, query?: Record<string, string>): APIGatewayProxyEventV2 {
  const parts = /^\/api\/extras\/([^/]+)\/([^/]+)$/.exec(path);
  return {
    version: '2.0',
    rawPath: path,
    queryStringParameters: query,
    ...(parts && {
      pathParameters: { date: decodeURIComponent(parts[1]!), id: decodeURIComponent(parts[2]!) },
    }),
    requestContext: { requestId: 'req-1', http: { method: 'GET', path } },
  } as unknown as APIGatewayProxyEventV2;
}

async function call(
  extras: ExtraSource | undefined,
  path: string,
  now: string,
  query?: Record<string, string>,
  tracks: DailyTrack[] = [],
) {
  const handler = createApiHandler({
    repository: new InMemoryTrackRepository(tracks),
    now: () => new Date(now),
    ...(extras && { extras }),
  });
  const response = (await handler(
    event(path, query),
    context,
  )) as APIGatewayProxyStructuredResultV2;
  return {
    status: response.statusCode as number,
    headers: response.headers as Record<string, string>,
    body: JSON.parse(response.body as string) as unknown,
  };
}

const PUBLIC_KEYS = [
  'date',
  'id',
  'publishAt',
  'title',
  'artist',
  'album',
  'releaseYear',
  'description',
  'descriptionEn',
];

describe('rutas públicas', () => {
  it('declara las extraordinarias sin tocar las rutas ordinarias', () => {
    expect([...PUBLIC_ROUTE_KEYS].sort()).toEqual([
      'GET /api/extras',
      'GET /api/extras/{date}/{id}',
      'GET /api/extras/{date}/{id}/cover-art',
      'GET /api/extras/{date}/{id}/spotify',
      'GET /api/tracks',
      'GET /api/tracks/today',
      'GET /api/tracks/{date}',
      'GET /api/tracks/{date}/cover-art',
      'GET /api/tracks/{date}/spotify',
    ]);
  });
});

describe('GET /api/extras/{date}/{id}', () => {
  const at = '2027-03-10T15:00:00.000Z';

  it('no es visible antes de su publishAt y sí desde ese instante', async () => {
    const extras = source([extra()]);
    const before = await call(
      extras,
      '/api/extras/2027-03-10/ext_aaaaaaaaaaaa',
      '2027-03-10T14:59:59.999Z',
    );
    expect(before.status).toBe(404);
    expect(before.body).toEqual<ErrorResponse>({
      error: {
        code: 'EXTRA_NOT_FOUND',
        message: 'No extra edition published for 2027-03-10/ext_aaaaaaaaaaaa',
        requestId: 'req-1',
      },
    });
    const during = await call(extras, '/api/extras/2027-03-10/ext_aaaaaaaaaaaa', at);
    expect(during.status).toBe(200);
    expect((during.body as ExtraResponse).data.id).toBe('ext_aaaaaaaaaaaa');
    const after = await call(
      extras,
      '/api/extras/2027-03-10/ext_aaaaaaaaaaaa',
      '2027-12-31T00:00:00Z',
    );
    expect(after.status).toBe(200);
  });

  it('la visibilidad no depende de la zona del visitante', async () => {
    const extras = source([extra()]);
    for (const timezone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'America/Cordoba']) {
      expect(
        (
          await call(extras, '/api/extras/2027-03-10/ext_aaaaaaaaaaaa', '2027-03-10T14:00:00Z', {
            timezone,
          })
        ).status,
      ).toBe(404);
      expect(
        (await call(extras, '/api/extras/2027-03-10/ext_aaaaaaaaaaaa', at, { timezone })).status,
      ).toBe(200);
    }
  });

  it('expone solo los campos públicos, sin motivo, datos administrativos ni de Spotify', async () => {
    const internal = {
      ...extra(),
      // Campos heredados que un ítem viejo puede tener en la tabla: nunca salen.
      spotifyTrackId: `${'x'.repeat(21)}1`,
      spotifyUrl: `https://open.spotify.com/track/${'x'.repeat(21)}1`,
      coverUrl: 'https://i.scdn.co/image/abc',
      reason: 'Motivo interno de la solicitud',
      principal: 'arn:aws:iam::650387442642:user/editor',
      actor: 'mati',
      approvedAt: '2027-03-01T10:00:00.000Z',
      workId: 'wrk_1',
      recordingId: 'rec_1',
      rulesVersion: 'policy-1.2',
      guideVersion: 'v3',
      templateVersion: 't1',
      ephemerisId: 'eph_1',
      requestId: 'req-interno',
      version: 4,
    } as ExtraProjection;
    const response = await call(source([internal]), '/api/extras/2027-03-10/ext_aaaaaaaaaaaa', at);
    const data = (response.body as ExtraResponse).data as unknown as Record<string, unknown>;
    expect(Object.keys(data).sort()).toEqual([...PUBLIC_KEYS].sort());
    expect(response.headers['content-type']).toContain('application/json');
    expect(JSON.stringify(response.body)).not.toMatch(
      /Motivo interno|arn:aws|wrk_1|rec_1|eph_1|spotify|scdn|xxxxx/i,
    );
  });

  it('una extraordinaria incompleta o previa al lanzamiento responde el mismo 404', async () => {
    const cases = [
      extra({ descriptionEn: '' }),
      extra({ description: 'corta' }),
      extra({ album: ' ' }),
      extra({ date: '2026-12-31', publishAt: '2026-12-31T12:00:00Z' }),
      extra({ publishAt: 'no es un instante' }),
    ];
    for (const item of cases) {
      const response = await call(
        source([item]),
        `/api/extras/${item.date}/ext_aaaaaaaaaaaa`,
        '2027-06-01T00:00:00Z',
      );
      expect(response.status).toBe(404);
      expect((response.body as ErrorResponse).error.code).toBe('EXTRA_NOT_FOUND');
    }
  });

  it('valida fecha e identificador antes de leer la tabla', async () => {
    const extras = source([extra()]);
    const badDate = await call(extras, '/api/extras/2027-02-30/ext_aaaaaaaaaaaa', at);
    expect(badDate.status).toBe(400);
    expect((badDate.body as ErrorResponse).error.code).toBe('INVALID_DATE');
    const badId = await call(extras, `/api/extras/2027-03-10/${encodeURIComponent('a#b')}`, at);
    expect(badId.status).toBe(400);
    expect((badId.body as ErrorResponse).error.code).toBe('INVALID_EXTRA_ID');
    expect(extras.reads).toBe(0);
  });

  it('distingue varias extraordinarias del mismo día', async () => {
    const extras = source([
      extra(),
      extra({ id: 'ext_bbbbbbbbbbbb', title: 'Otra', publishAt: '2027-03-10T20:00:00Z' }),
    ]);
    const first = await call(
      extras,
      '/api/extras/2027-03-10/ext_aaaaaaaaaaaa',
      '2027-03-10T21:00:00Z',
    );
    const second = await call(
      extras,
      '/api/extras/2027-03-10/ext_bbbbbbbbbbbb',
      '2027-03-10T21:00:00Z',
    );
    expect((first.body as ExtraResponse).data.title).toBe('Tema extra');
    expect((second.body as ExtraResponse).data.title).toBe('Otra');
  });

  it('sin fuente configurada responde 404', async () => {
    expect((await call(undefined, '/api/extras/2027-03-10/ext_aaaaaaaaaaaa', at)).status).toBe(404);
  });
});

describe('GET /api/extras', () => {
  const items = [
    extra({ id: 'ext_aaaaaaaaaaaa', publishAt: '2027-03-10T15:00:00Z' }),
    extra({ id: 'ext_bbbbbbbbbbbb', publishAt: '2027-03-10T20:00:00Z' }),
    extra({ date: '2027-02-01', id: 'ext_cccccccccccc', publishAt: '2027-02-01T03:00:00Z' }),
    extra({ date: '2027-04-01', id: 'ext_ffffffffffff', publishAt: '2027-04-01T00:00:00Z' }),
    extra({ date: '2027-01-15', id: 'ext_iiiiiiiiiiii', descriptionEn: '' }),
  ];

  it('lista solo las visibles, de la más reciente a la más antigua', async () => {
    const response = await call(source(items), '/api/extras', '2027-03-10T21:00:00Z');
    expect(response.status).toBe(200);
    const body = response.body as ExtraListResponse;
    expect(body.data.map((item) => item.id)).toEqual([
      'ext_bbbbbbbbbbbb',
      'ext_aaaaaaaaaaaa',
      'ext_cccccccccccc',
    ]);
    expect(body.pagination).toEqual({ limit: 30, nextCursor: null });
    expect(JSON.stringify(body)).not.toContain('ext_ffffffffffff');
  });

  it('pagina con cursor opaco sin repetir ni saltar', async () => {
    const extras = source(items);
    const now = '2027-03-10T21:00:00Z';
    const first = (await call(extras, '/api/extras', now, { limit: '2' }))
      .body as ExtraListResponse;
    expect(first.data.map((item) => item.id)).toEqual(['ext_bbbbbbbbbbbb', 'ext_aaaaaaaaaaaa']);
    expect(first.pagination.nextCursor).toEqual(expect.any(String));
    const second = (
      await call(extras, '/api/extras', now, {
        limit: '2',
        cursor: first.pagination.nextCursor as string,
      })
    ).body as ExtraListResponse;
    expect(second.data.map((item) => item.id)).toEqual(['ext_cccccccccccc']);
    expect(second.pagination.nextCursor).toBeNull();
  });

  it('un cursor que apunta al futuro no revela extraordinarias no publicadas', async () => {
    const cursor = encodeExtraCursor({
      publishAt: '2099-01-01T00:00:00.000Z',
      key: '2099-01-01#ext_zzzzzzzzzzzz',
    });
    const body = (await call(source(items), '/api/extras', '2027-03-10T21:00:00Z', { cursor }))
      .body as ExtraListResponse;
    expect(body.data.map((item) => item.id)).toEqual([
      'ext_bbbbbbbbbbbb',
      'ext_aaaaaaaaaaaa',
      'ext_cccccccccccc',
    ]);
  });

  it('desempata por fecha e identificador cuando coinciden los instantes', async () => {
    const same = '2027-03-10T15:00:00Z';
    const body = (
      await call(
        source([
          extra({ id: 'ext_aaaaaaaaaaaa', publishAt: same }),
          extra({ id: 'ext_bbbbbbbbbbbb', publishAt: same }),
          extra({ id: 'ext_cccccccccccc', publishAt: same }),
        ]),
        '/api/extras',
        '2027-03-11T00:00:00Z',
        { limit: '1' },
      )
    ).body as ExtraListResponse;
    expect(body.data.map((item) => item.id)).toEqual(['ext_cccccccccccc']);
  });

  it('rechaza parámetros inválidos con las convenciones de la API', async () => {
    const queries: Record<string, string>[] = [
      { limit: '0' },
      { limit: '101' },
      { cursor: 'nope' },
    ];
    for (const query of queries) {
      const response = await call(source(items), '/api/extras', '2027-03-10T21:00:00Z', query);
      expect(response.status).toBe(400);
      expect((response.body as ErrorResponse).error.code).toBe('INVALID_QUERY_PARAMETER');
    }
  });

  it('sin fuente configurada devuelve una lista vacía', async () => {
    const body = (await call(undefined, '/api/extras', '2027-03-10T21:00:00Z'))
      .body as ExtraListResponse;
    expect(body).toEqual({ data: [], pagination: { limit: 30, nextCursor: null } });
  });
});

describe('las rutas ordinarias no incluyen extraordinarias', () => {
  const ordinary: DailyTrack = {
    date: '2027-03-10',
    title: 'Tema diario',
    artist: 'Otro artista',
    album: 'Disco',
    releaseYear: 1980,
    selectionCriterion: 'editorial',
    createdAt: '2027-02-01T00:00:00.000Z',
    description: DESCRIPTION,
  };

  it('/tracks, /tracks/today y /tracks/{date} conservan su contrato', async () => {
    const extras = source([extra()]);
    const now = '2027-03-10T21:00:00Z';
    const today = (await call(extras, '/api/tracks/today', now, undefined, [ordinary]))
      .body as TrackResponse;
    expect(today.data.title).toBe('Tema diario');
    const list = (await call(extras, '/api/tracks', now, undefined, [ordinary]))
      .body as TrackListResponse;
    expect(list.data.map((item) => item.title)).toEqual(['Tema diario']);
    expect(JSON.stringify(list)).not.toContain('Tema extra');
    expect(extras.reads).toBe(0);
  });
});

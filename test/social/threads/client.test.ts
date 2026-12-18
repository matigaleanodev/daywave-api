import { describe, expect, it } from 'vitest';
import { SocialRequestError } from '../../../src/social/types.ts';
import {
  countThreadsTextLength,
  createThreadsClient,
  type ThreadsClientOptions,
} from '../../../src/social/threads/client.ts';
import { createThreadsSimulator, type ThreadsSimulator } from '../../support/threads-simulator.ts';

const PERMALINK = 'https://daywave.app/en/2027/01/01';
const post = {
  text: `Under the Bridge, Red Hot Chili Peppers (1991). ${PERMALINK}`,
  image: {
    url: 'https://media.daywave.app/social/2027-01-01-threads.png',
    alt: 'Daywave edition 001',
  },
};

function setup(
  simulatorOptions: Parameters<typeof createThreadsSimulator>[0] = {},
  clientOptions: Partial<ThreadsClientOptions> = {},
) {
  let clock = Date.parse('2027-01-01T12:00:00Z');
  const sim = createThreadsSimulator({ now: () => new Date(clock), ...simulatorOptions });
  const sleeps: number[] = [];
  const client = createThreadsClient(
    { accessToken: sim.accessToken, userId: sim.userId, username: 'Daywave365' },
    {
      fetch: sim.fetch,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      ...clientOptions,
    },
  );
  return {
    sim,
    client,
    sleeps,
    advance: (ms: number) => (clock += ms),
    deadline: (ms = 120_000) => clock + ms,
  };
}

async function failure(promise: Promise<unknown>): Promise<SocialRequestError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(SocialRequestError);
  return error as SocialRequestError;
}

const writes = (sim: ThreadsSimulator) => sim.calls.filter((call) => call.method !== 'GET');

describe('Threads client: publicación', () => {
  it('publica una imagen con contenedor, espera FINISHED y devuelve el ID y el enlace', async () => {
    const { sim, client, deadline } = setup({ pollsUntilReady: 2 });
    const published = await client.publish(post, { deadline: deadline() });

    expect(sim.posts).toHaveLength(1);
    expect(published).toEqual({ postId: sim.posts[0]!.id, permalink: sim.posts[0]!.permalink });
    expect(sim.calls.map((call) => call.endpoint)).toEqual([
      'me',
      'quota',
      'create',
      'status',
      'status',
      'status',
      'publish',
      'media',
    ]);
    const create = sim.callsTo('create')[0]!;
    expect(create.path).toBe(`/v1.0/${sim.userId}/threads`);
    expect(Object.fromEntries(create.params)).toMatchObject({
      media_type: 'IMAGE',
      image_url: post.image.url,
      alt_text: post.image.alt,
      text: post.text,
    });
    expect(sim.callsTo('publish')[0]!.params.get('creation_id')).toBe(sim.posts[0]!.containerId);
    expect(sim.posts[0]).toMatchObject({ text: post.text, imageUrl: post.image.url });
  });

  it('manda el token en el cuerpo de las escrituras, nunca en la URL', async () => {
    const urls: string[] = [];
    const sim = createThreadsSimulator({ pollsUntilReady: 0 });
    const client = createThreadsClient(
      { accessToken: sim.accessToken, userId: sim.userId, username: 'daywave365' },
      {
        fetch: (input, init) => {
          if ((init?.method ?? 'GET') !== 'GET') urls.push(String(input));
          return sim.fetch(input, init);
        },
        sleep: async () => {},
      },
    );
    await client.publish(post, { deadline: Date.now() + 60_000 });
    expect(urls).toHaveLength(2);
    for (const url of urls) expect(url).not.toContain(sim.accessToken);
  });

  it('rechaza una cuenta distinta de la oficial antes de escribir', async () => {
    const { sim, client, deadline } = setup({ username: 'otra_cuenta' });
    const error = await failure(client.publish(post, { deadline: deadline() }));
    expect(error).toMatchObject({ reason: 'AUTH', beforeWrite: true });
    expect(writes(sim)).toEqual([]);
  });

  it('rechaza un ID de usuario distinto del configurado antes de escribir', async () => {
    const sim = createThreadsSimulator();
    const client = createThreadsClient(
      { accessToken: sim.accessToken, userId: '999', username: 'daywave365' },
      { fetch: sim.fetch, sleep: async () => {} },
    );
    const error = await failure(client.publish(post, { deadline: Date.now() + 60_000 }));
    expect(error).toMatchObject({ reason: 'AUTH', beforeWrite: true });
    expect(writes(sim)).toEqual([]);
  });

  it('un token inválido es AUTH antes de escribir y el mensaje no lo incluye', async () => {
    const sim = createThreadsSimulator();
    const client = createThreadsClient(
      { accessToken: 'secret-token-value', userId: sim.userId, username: 'daywave365' },
      { fetch: sim.fetch, sleep: async () => {} },
    );
    const error = await failure(client.publish(post, { deadline: Date.now() + 60_000 }));
    expect(error).toMatchObject({ reason: 'AUTH', beforeWrite: true, status: 400 });
    expect(error.message).not.toContain('secret-token-value');
    expect(error.diagnostic).toMatchObject({ code: expect.any(Number) });
    expect(JSON.stringify(error.diagnostic)).not.toContain('secret-token-value');
    expect(writes(sim)).toEqual([]);
  });

  it('no escribe si la cuota de 250 publicaciones diarias está agotada', async () => {
    const { sim, client, deadline } = setup({ quotaUsage: 250 });
    const error = await failure(client.publish(post, { deadline: deadline() }));
    expect(error).toMatchObject({ reason: 'RATE_LIMIT', beforeWrite: true });
    expect(writes(sim)).toEqual([]);
  });

  it('rechaza localmente un texto de más de 500 caracteres contando los emojis por bytes', async () => {
    const { sim, client, deadline } = setup();
    const text = `${'a'.repeat(490)} 🎸🎸🎸`;
    expect(countThreadsTextLength(text)).toBe(503);
    const error = await failure(client.publish({ ...post, text }, { deadline: deadline() }));
    expect(error).toMatchObject({ reason: 'REJECTED', beforeWrite: true });
    expect(sim.calls).toEqual([]);
  });

  it('cuenta las letras acentuadas como un carácter', () => {
    expect(countThreadsTextLength('Canción')).toBe(7);
  });

  it('rechaza localmente más de cinco enlaces distintos', async () => {
    const { sim, client, deadline } = setup();
    const links = Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`).join(' ');
    const error = await failure(client.publish({ ...post, text: links }, { deadline: deadline() }));
    expect(error).toMatchObject({ reason: 'REJECTED', beforeWrite: true });
    expect(sim.calls).toEqual([]);
  });

  it('rechaza localmente un texto alternativo de más de 1000 caracteres o una imagen sin https', async () => {
    const { sim, client, deadline } = setup();
    const longAlt = { ...post, image: { ...post.image, alt: 'a'.repeat(1001) } };
    const plainHttp = { ...post, image: { ...post.image, url: 'http://media.daywave.app/a.png' } };
    for (const candidate of [longAlt, plainHttp]) {
      const error = await failure(client.publish(candidate, { deadline: deadline() }));
      expect(error).toMatchObject({ reason: 'REJECTED', beforeWrite: true });
    }
    expect(sim.calls).toEqual([]);
  });

  it('si el contenedor termina en ERROR no publica', async () => {
    const { sim, client, deadline } = setup();
    sim.state.nextContainerError = 'UNKNOWN';
    const error = await failure(client.publish(post, { deadline: deadline() }));
    expect(error).toMatchObject({ reason: 'REJECTED', beforeWrite: true });
    expect(sim.callsTo('publish')).toEqual([]);
  });

  it('si el contenedor no está listo antes del plazo no publica', async () => {
    const { sim, client, deadline } = setup({ pollsUntilReady: 1_000 });
    const error = await failure(client.publish(post, { deadline: deadline(30_000) }));
    expect(error).toMatchObject({ reason: 'RESERVATION_EXPIRED', beforeWrite: true });
    expect(sim.callsTo('publish')).toEqual([]);
    expect(sim.posts).toEqual([]);
  });

  it('un fallo al crear el contenedor no publica nada y es UNAVAILABLE', async () => {
    const { sim, client, deadline } = setup();
    sim.failNext('create', { kind: 'http', status: 503 });
    const error = await failure(client.publish(post, { deadline: deadline() }));
    expect(error).toMatchObject({ reason: 'UNAVAILABLE', beforeWrite: true, status: 503 });
    expect(sim.callsTo('publish')).toEqual([]);
  });

  it('reintenta las lecturas transitorias', async () => {
    const { sim, client, deadline } = setup({ pollsUntilReady: 0 });
    sim.failNext('me', { kind: 'http', status: 502 });
    sim.failNext('status', { kind: 'network' });
    await client.publish(post, { deadline: deadline() });
    expect(sim.posts).toHaveLength(1);
    expect(sim.callsTo('me')).toHaveLength(2);
  });

  it('un límite de tasa al publicar es RATE_LIMIT sin escritura', async () => {
    const { sim, client, deadline } = setup({ pollsUntilReady: 0 });
    sim.failNext('publish', { kind: 'graph-error', code: 4, transient: true });
    const error = await failure(client.publish(post, { deadline: deadline() }));
    expect(error).toMatchObject({ reason: 'RATE_LIMIT', beforeWrite: true });
    expect(sim.posts).toEqual([]);
  });

  it('un rechazo del contenido al publicar es REJECTED sin escritura', async () => {
    const { sim, client, deadline } = setup({ pollsUntilReady: 0 });
    sim.failNext('publish', { kind: 'graph-error', code: 100, message: 'Invalid parameter' });
    const error = await failure(client.publish(post, { deadline: deadline() }));
    expect(error).toMatchObject({ reason: 'REJECTED', beforeWrite: true });
  });

  it('no inicia la publicación si el plazo venció mientras preparaba el contenedor', async () => {
    const sim = createThreadsSimulator({ pollsUntilReady: 0 });
    let clock = 0;
    const client = createThreadsClient(
      { accessToken: sim.accessToken, userId: sim.userId, username: 'daywave365' },
      {
        fetch: async (input, init) => {
          clock += 5_000;
          return sim.fetch(input, init);
        },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    );
    const error = await failure(client.publish(post, { deadline: 12_000 }));
    expect(error).toMatchObject({ reason: 'RESERVATION_EXPIRED', beforeWrite: true });
    expect(sim.callsTo('create')).toHaveLength(1);
    expect(sim.callsTo('publish')).toEqual([]);
  });

  it('no hace nada si el plazo ya venció', async () => {
    const { sim, client, deadline } = setup();
    const error = await failure(client.publish(post, { deadline: deadline(-1) }));
    expect(error).toMatchObject({ reason: 'RESERVATION_EXPIRED', beforeWrite: true });
    expect(sim.calls).toEqual([]);
  });

  describe('resultados ambiguos al publicar', () => {
    it('si se perdió la respuesta pero el contenedor quedó PUBLISHED, recupera la publicación', async () => {
      const { sim, client, deadline } = setup({ pollsUntilReady: 0 });
      sim.failNext('publish', { kind: 'lost-response' });
      const published = await client.publish(post, { deadline: deadline() });
      expect(sim.posts).toHaveLength(1);
      expect(published).toEqual({ postId: sim.posts[0]!.id, permalink: sim.posts[0]!.permalink });
      expect(sim.callsTo('publish')).toHaveLength(1);
    });

    it('si no llegó al servidor queda AMBIGUOUS y nunca reenvía el POST', async () => {
      const { sim, client, deadline } = setup({ pollsUntilReady: 0 });
      sim.failNext('publish', { kind: 'network' });
      const error = await failure(client.publish(post, { deadline: deadline() }));
      expect(error).toMatchObject({ reason: 'AMBIGUOUS', beforeWrite: false });
      expect(sim.callsTo('publish')).toHaveLength(1);
      expect(sim.posts).toEqual([]);
    });

    it.each([
      ['un timeout', { kind: 'timeout' } as const],
      ['un 400 sin error estructurado', { kind: 'http', status: 400 } as const],
      ['un 503', { kind: 'http', status: 503 } as const],
      ['un error transitorio de Meta', { kind: 'graph-error', status: 500, code: 2 } as const],
      ['un duplicado', { kind: 'graph-error', code: 506 } as const],
    ])('%s al publicar es AMBIGUOUS sin reenviar', async (_label, injected) => {
      const { sim, client, deadline } = setup({ pollsUntilReady: 0 });
      sim.failNext('publish', injected);
      const error = await failure(client.publish(post, { deadline: deadline() }));
      expect(error).toMatchObject({ reason: 'AMBIGUOUS', beforeWrite: false });
      expect(sim.callsTo('publish')).toHaveLength(1);
    });

    it('una respuesta 200 ilegible es AMBIGUOUS', async () => {
      const { sim, client, deadline } = setup({ pollsUntilReady: 0 });
      sim.failNext('publish', { kind: 'http', status: 200, body: { unexpected: true } });
      const error = await failure(client.publish(post, { deadline: deadline() }));
      expect(error).toMatchObject({ reason: 'AMBIGUOUS', beforeWrite: false });
    });

    it('si el contenedor dice PUBLISHED pero la lista aún no la muestra, queda AMBIGUOUS', async () => {
      const { sim, client, deadline } = setup({ pollsUntilReady: 0 });
      sim.failNext('publish', { kind: 'lost-response' });
      sim.failNext('list', { kind: 'http', status: 200, body: { data: [], paging: {} } });
      const error = await failure(client.publish(post, { deadline: deadline() }));
      expect(error).toMatchObject({ reason: 'AMBIGUOUS', beforeWrite: false });
      expect(sim.posts).toHaveLength(1);
    });
  });

  it('si falla la lectura del enlace después de publicar, devuelve igual el ID', async () => {
    const { sim, client, deadline } = setup({ pollsUntilReady: 0 });
    sim.failNext('media', { kind: 'http', status: 500 });
    sim.failNext('media', { kind: 'http', status: 500 });
    sim.failNext('media', { kind: 'http', status: 500 });
    const published = await client.publish(post, { deadline: deadline() });
    expect(published).toEqual({ postId: sim.posts[0]!.id });
  });
});

describe('Threads client: búsqueda para reconciliar', () => {
  it('encuentra la publicación propia por el enlace, recorriendo páginas', async () => {
    const { sim, client } = setup({ pageSize: 2 });
    sim.addPost({ text: `Old edition ${PERMALINK}`, timestamp: '2026-12-31T10:00:00+0000' });
    const wanted = sim.addPost({ text: `New ${PERMALINK}`, timestamp: '2027-01-01T12:00:05+0000' });
    for (let i = 0; i < 5; i += 1) {
      sim.addPost({ text: `Other ${i}`, timestamp: `2027-01-01T12:0${i + 1}:00+0000` });
    }
    const found = await client.findPublished(PERMALINK, '2027-01-01T00:00:00.000Z');
    expect(found).toEqual({ postId: wanted.id, permalink: wanted.permalink });
    const list = sim.callsTo('list');
    expect(list.length).toBeGreaterThan(1);
    expect(list[0]!.params.get('since')).toBe(String(Date.parse('2027-01-01T00:00:00Z') / 1000));
  });

  it('también reconoce el enlace como adjunto', async () => {
    const { sim, client } = setup();
    const wanted = sim.addPost({
      text: 'Song of the day',
      linkAttachment: PERMALINK,
      timestamp: '2027-01-01T12:00:05+0000',
    });
    expect(await client.findPublished(PERMALINK, '2027-01-01T00:00:00Z')).toMatchObject({
      postId: wanted.id,
    });
  });

  it('devuelve null solo si recorrió todo y no está', async () => {
    const { sim, client } = setup({ pageSize: 2 });
    for (let i = 0; i < 5; i += 1) {
      sim.addPost({ text: `Other ${i}`, timestamp: `2027-01-01T12:0${i}:00+0000` });
    }
    expect(await client.findPublished(PERMALINK, '2027-01-01T00:00:00Z')).toBeNull();
  });

  it('no confunde el enlace de otra fecha que empieza igual', async () => {
    const { sim, client } = setup();
    sim.addPost({ text: `${PERMALINK}0 x`, timestamp: '2027-01-01T12:00:05+0000' });
    sim.addPost({ text: `${PERMALINK}/extra`, timestamp: '2027-01-01T12:00:06+0000' });
    expect(await client.findPublished(PERMALINK, '2027-01-01T00:00:00Z')).toBeNull();
  });

  it('si una página falla lanza un error en vez de devolver null', async () => {
    const { sim, client } = setup({ pageSize: 1 });
    sim.addPost({ text: 'a', timestamp: '2027-01-01T12:00:00+0000' });
    sim.addPost({ text: 'b', timestamp: '2027-01-01T12:01:00+0000' });
    for (let i = 0; i < 4; i += 1) sim.failNext('list', { kind: 'http', status: 500 });
    const error = await failure(client.findPublished(PERMALINK, '2027-01-01T00:00:00Z'));
    expect(error.reason).toBe('UNAVAILABLE');
  });

  it('un cursor repetido es un error, no un resultado vacío', async () => {
    const { sim, client } = setup();
    const page = {
      data: [{ id: '1', text: 'other' }],
      paging: { cursors: { after: 'same' }, next: 'https://graph.threads.com/v1.0/next' },
    };
    sim.failNext('list', { kind: 'http', status: 200, body: page });
    sim.failNext('list', { kind: 'http', status: 200, body: page });
    const error = await failure(client.findPublished(PERMALINK, '2027-01-01T00:00:00Z'));
    expect(error.reason).toBe('AMBIGUOUS');
  });

  it('rechaza un since inválido o anterior al inicio de la API', async () => {
    const { client } = setup();
    await expect(client.findPublished(PERMALINK, 'ayer')).rejects.toThrow();
    await expect(client.findPublished(PERMALINK, '2020-01-01T00:00:00Z')).rejects.toThrow();
  });
});

describe('Threads client: check', () => {
  it('informa la cuenta, el vencimiento del token y los permisos sin escribir', async () => {
    const { client, sim } = setup();
    expect(await client.check()).toEqual({
      accountId: sim.userId,
      username: 'daywave365',
      tokenExpiresAt: new Date(sim.state.tokenExpiresAt * 1000).toISOString(),
      permissions: ['threads_basic', 'threads_content_publish', 'threads_delete'],
    });
    expect(sim.callsTo('debug')[0]!.params.get('input_token')).toBe(sim.accessToken);
    expect(writes(sim)).toEqual([]);
  });

  it('si debug_token falla devuelve igual la identidad', async () => {
    const { client, sim } = setup();
    sim.failNext('debug', { kind: 'graph-error', code: 100 });
    expect(await client.check()).toEqual({ accountId: sim.userId, username: 'daywave365' });
  });

  it('una cuenta distinta es AUTH', async () => {
    const { client } = setup({ username: 'otra' });
    await expect(client.check()).rejects.toMatchObject({ reason: 'AUTH' });
  });
});

describe('Threads client: operación', () => {
  it('verifica la identidad y lee la cuota', async () => {
    const { client, sim } = setup({ quotaUsage: 3 });
    expect(await client.verifyIdentity()).toEqual({ id: sim.userId, username: 'daywave365' });
    expect(await client.publishingQuota()).toEqual({ used: 3, total: 250, windowSeconds: 86_400 });
  });

  it('lee y borra una publicación propia', async () => {
    const { client, sim, deadline } = setup({ pollsUntilReady: 0 });
    const { postId } = await client.publish(post, { deadline: deadline() });
    expect(await client.getPost(postId)).toMatchObject({ id: postId, text: post.text });
    await client.deletePost(postId);
    expect(sim.posts).toEqual([]);
  });

  it('renueva el token de larga duración', async () => {
    const { client, sim } = setup();
    const before = sim.accessToken;
    const refreshed = await client.refreshAccessToken();
    expect(refreshed.accessToken).toBe(sim.accessToken);
    expect(refreshed.accessToken).not.toBe(before);
    expect(refreshed.expiresInSeconds).toBeGreaterThan(0);
    expect(sim.callsTo('refresh')[0]!.params.get('grant_type')).toBe('th_refresh_token');
  });

  it('expone el canal threads', () => {
    expect(setup().client.channel).toBe('threads');
  });
});

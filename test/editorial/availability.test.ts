import { describe, expect, it } from 'vitest';
import {
  applyResult,
  availabilityOf,
  availabilityVerdictOf,
  createAvailabilityService,
  DEFAULT_RETRY_AFTER_MS,
  dueReason,
  extendSpotifyBlock,
  isConfirmedUnavailable,
  readSpotifyBlock,
  subjectOf,
  visibleFrom,
  type Availability,
  type LinkWithAvailability,
} from '../../src/editorial/availability.ts';
import type { EditorialEvent } from '../../src/editorial/types.ts';
import type { PlaybackResolver, Resolution } from '../../src/links/playback.ts';
import { work, world } from '../support/editorial.ts';
import {
  ambiguous,
  available,
  expectNoSpotify,
  failure,
  fakeResolver,
  notFound,
  notPlayable,
  putLink,
  recordWrites,
} from './support/playback.ts';

const at = (iso: string) => new Date(iso);
const H = 3_600_000;

/** Dos fechas asignadas: 4 y 5 de enero, cada una con su enlace propio (sin datos de Spotify). */
async function scheduled() {
  const w = world([work(1), work(2), work(3)]);
  const first = await w.approved(1, { link: false });
  const second = await w.approved(2, { link: false });
  await putLink(w.store, 'rec_1');
  await putLink(w.store, 'rec_2');
  await w.service.assign('2027-01-04', first);
  await w.service.assign('2027-01-05', second);
  let ids = 0;
  const availability = (resolver: PlaybackResolver, maxRequests?: number) =>
    createAvailabilityService({
      store: w.store,
      catalog: w.catalog,
      resolver,
      now: () => w.clock.now,
      newId: () => `id${(ids += 1)}`,
      ...(maxRequests !== undefined && { maxRequests }),
    });
  const link = async (n: number) =>
    (await w.store.get('LINK', `spotify#rec_${n}`))?.data as LinkWithAvailability;
  const events = async () =>
    [...(await w.store.list('EVENT#2026')), ...(await w.store.list('EVENT#2027'))]
      .map((i) => i.data as EditorialEvent)
      .filter((e) => e.action === 'availability-checked');
  return { ...w, first, second, availability, link, events };
}

describe('dueReason', () => {
  const link: LinkWithAvailability = { identification: 'verified', linkedAt: '2026-12-01T00:00Z' };
  const date = '2027-01-04';
  const start = visibleFrom(date);
  const state = (extra: Partial<Availability> = {}): Availability => ({
    ...subjectOf('rec_1', link),
    status: 'ok',
    checkedAt: new Date(start - 70 * H).toISOString(),
    negatives: 0,
    attempts: 0,
    ...extra,
  });

  it('la fecha empieza a verse en UTC+14, el día anterior a las 10:00 UTC', () => {
    expect(new Date(start).toISOString()).toBe('2027-01-03T10:00:00.000Z');
  });

  it('toca a las 72 h y a las 24 h antes de verse, y nunca después', () => {
    expect(dueReason(date, link, start - 73 * H)).toBeUndefined();
    expect(dueReason(date, link, start - 72 * H)).toBe('checkpoint-72h');
    expect(dueReason(date, link, start - 10 * H)).toBe('checkpoint-24h');
    expect(dueReason(date, link, start)).toBeUndefined();
    const checked = { ...link, availability: state() };
    expect(dueReason(date, checked, start - 30 * H, 'rec_1')).toBeUndefined();
    expect(dueReason(date, checked, start - 24 * H, 'rec_1')).toBe('checkpoint-24h');
  });

  it('lo comprobado con otra identificación, otras objeciones u otra grabación no vale', () => {
    const unavailable = state({ status: 'unavailable', negatives: 2 });
    const own = { ...link, availability: unavailable };
    expect(availabilityOf(own, 'rec_1')).toBe('unavailable');
    expect(availabilityOf(own, 'rec_9')).toBe('unknown');
    const accepted: LinkWithAvailability = {
      ...own,
      identification: 'accepted',
      tolerate: ['duration-mismatch'],
    };
    expect(availabilityOf(accepted)).toBe('unknown');
    expect(dueReason(date, accepted, start - 30 * H)).toBe('checkpoint-72h');
    const tolerated: LinkWithAvailability = { ...own, tolerate: ['other-version'] };
    expect(isConfirmedUnavailable(tolerated)).toBe(false);
  });

  it('un estado legado atado a una pista se ignora', () => {
    const legacy = {
      ...link,
      trackId: 'legacy',
      availability: { trackId: 'legacy', status: 'unavailable', negatives: 2, attempts: 0 },
    } as unknown as LinkWithAvailability;
    expect(availabilityOf(legacy)).toBe('unknown');
    expect(dueReason(date, legacy, start - 30 * H)).toBe('checkpoint-72h');
  });
});

describe('applyResult', () => {
  const t0 = '2027-01-01T10:00:00.000Z';
  const plus = (ms: number) => new Date(Date.parse(t0) + ms).toISOString();
  const subject = subjectOf('rec_1', { identification: 'verified' });

  it('dos negativas separadas al menos una hora confirman que no está disponible', () => {
    const one = applyResult(undefined, subject, notFound, t0);
    expect(one).toMatchObject({ status: 'unknown', negatives: 1, negativeSince: t0 });
    const soon = applyResult(one, subject, notPlayable, plus(30 * 60_000));
    expect(soon).toMatchObject({ status: 'unknown', negatives: 1 });
    const later = applyResult(soon, subject, notPlayable, plus(H));
    expect(later).toMatchObject({
      status: 'unavailable',
      negatives: 2,
      lastReason: 'not-playable',
    });
  });

  it('una resolución disponible borra las negativas y nunca guarda el ID', () => {
    const one = applyResult(undefined, subject, notFound, t0);
    const ok = applyResult(one, subject, available(7), plus(H));
    expect(ok).toEqual({
      ...subject,
      status: 'ok',
      checkedAt: plus(H),
      attemptedAt: plus(H),
      negatives: 0,
      attempts: 0,
    });
    expectNoSpotify(ok);
  });

  it.each(['timeout', 'rate-limited', 'auth', 'outage'] as const)(
    'una falla técnica (%s) no concluye ni cambia el estado',
    (error) => {
      const ok = applyResult(undefined, subject, available(), t0);
      const failed = applyResult(ok, subject, failure(error, 1000), plus(H));
      expect(failed).toMatchObject({
        status: 'ok',
        attempts: 1,
        lastReason: error,
        checkedAt: t0,
        negatives: 0,
      });
      const one = applyResult(undefined, subject, notFound, t0);
      expect(applyResult(one, subject, failure(error), plus(2 * H))).toMatchObject({
        status: 'unknown',
        negatives: 1,
        negativeSince: t0,
        attempts: 1,
      });
    },
  );

  it('un resultado ambiguo es un estado aparte y no cuenta como negativa', () => {
    const one = applyResult(undefined, subject, notFound, t0);
    const unclear = applyResult(one, subject, ambiguous, plus(H));
    expect(unclear).toMatchObject({
      status: 'ambiguous',
      negatives: 0,
      lastReason: 'ambiguous',
      checkedAt: plus(H),
    });
    expect(unclear.negativeSince).toBeUndefined();
    // Después de una ambigua, confirmar la caída vuelve a exigir dos negativas.
    const next = applyResult(unclear, subject, notFound, plus(2 * H));
    expect(next).toMatchObject({ status: 'ambiguous', negatives: 1 });
    expect(applyResult(next, subject, notFound, plus(3 * H)).status).toBe('unavailable');
  });

  it('un estado de otra identidad empieza de cero', () => {
    const other = applyResult(undefined, subject, notFound, t0);
    const accepted = subjectOf('rec_1', {
      identification: 'accepted',
      tolerate: ['other-version'],
    });
    expect(applyResult(other, accepted, notFound, plus(2 * H))).toMatchObject({
      identification: 'accepted',
      tolerate: ['other-version'],
      status: 'unknown',
      negatives: 1,
    });
  });
});

describe('createAvailabilityService', () => {
  it('resuelve cada fecha en sus puntos de control con datos propios, lo más cercano primero', async () => {
    const w = await scheduled();
    w.clock.now = at('2026-12-31T10:30:00Z');
    const resolver = fakeResolver();
    expect((await w.availability(resolver).due()).map((c) => [c.date, c.reason])).toEqual([
      ['2027-01-04', 'checkpoint-72h'],
    ]);
    const run = await w.availability(resolver).run();
    expect(run.requests).toBe(1);
    expect(resolver.calls).toEqual([
      expect.objectContaining({
        title: 'Tema 1',
        artist: 'Artista art_1',
        album: 'Disco 1',
        isrcs: [],
      }),
    ]);
    expect(run.checked[0]).toMatchObject({ result: 'available', status: 'ok' });
    expect(availabilityOf(await w.link(1))).toBe('ok');
    expectNoSpotify(run);
    expect((await w.availability(resolver).run()).requests).toBe(0);

    w.clock.now = at('2027-01-02T10:30:00Z');
    expect((await w.availability(resolver).due()).map((c) => [c.date, c.reason])).toEqual([
      ['2027-01-04', 'checkpoint-24h'],
      ['2027-01-05', 'checkpoint-72h'],
    ]);
  });

  it('confirma la caída con una segunda negativa una hora después, retira la proyección y avisa', async () => {
    const w = await scheduled();
    const resolver = fakeResolver({ queue: [notPlayable, notPlayable] });
    w.clock.now = at('2026-12-31T10:30:00Z');
    await w.availability(resolver).run();
    expect(isConfirmedUnavailable(await w.link(1))).toBe(false);
    expect(await w.store.get('TRACK', '2027-01-04')).not.toBeNull();

    w.clock.now = at('2026-12-31T11:00:00Z');
    expect(await w.availability(resolver).due()).toEqual([]);

    w.clock.now = at('2026-12-31T11:40:00Z');
    const run = await w.availability(resolver).run();
    expect(run.checked[0]).toMatchObject({ reason: 'confirmation', status: 'unavailable' });
    expect(isConfirmedUnavailable(await w.link(1))).toBe(true);
    expect(await w.store.get('TRACK', '2027-01-04')).toBeNull();
    expect((await w.store.get('DAY', '2027-01-04'))?.data).toMatchObject({ entryId: w.first });
    expect(run.incidents).toEqual([
      expect.objectContaining({
        kind: 'link-unavailable',
        key: 'link-unavailable#2027-01-04',
        level: 'operational',
        status: 'unavailable',
      }),
    ]);
    const events = await w.events();
    expect(events.map((e) => e.date)).toEqual(['2027-01-04', '2027-01-04']);
    expect(events[1]?.after).toEqual({
      status: 'unavailable',
      negatives: 2,
      reason: 'not-playable',
    });
    expectNoSpotify(events);
  });

  it('un resultado ambiguo no retira la edición, no es indisponibilidad y lo decide Mati', async () => {
    const w = await scheduled();
    const resolver = fakeResolver({ queue: [ambiguous, ambiguous] });
    w.clock.now = at('2026-12-31T10:30:00Z');
    const run = await w.availability(resolver).run();
    expect(run.checked[0]).toMatchObject({ result: 'ambiguous', status: 'ambiguous' });
    const link = await w.link(1);
    expect(availabilityVerdictOf(link)).toBe('ambiguous');
    expect(availabilityOf(link)).toBe('unknown');
    expect(isConfirmedUnavailable(link)).toBe(false);
    expect(await w.store.get('TRACK', '2027-01-04')).not.toBeNull();
    expect(run.incidents).toEqual([
      expect.objectContaining({
        kind: 'link-ambiguous',
        key: 'link-ambiguous#2027-01-04',
        level: 'decision',
        status: 'ambiguous',
      }),
    ]);
    // Una hora después no hay confirmación pendiente: la ambigüedad no es una negativa.
    w.clock.now = at('2026-12-31T11:40:00Z');
    expect(await w.availability(resolver).due()).toEqual([]);
    // El control de 24 h vuelve a resolverla.
    w.clock.now = at('2027-01-02T10:30:00Z');
    const later = await w.availability(fakeResolver()).run();
    expect(later.checked[0]).toMatchObject({ date: '2027-01-04', status: 'ok' });
    expect(later.incidents.filter((i) => i.kind === 'link-ambiguous')).toEqual([]);
  });

  it.each([
    ['timeout', []],
    ['outage', []],
    ['auth', ['link-check-failed#auth']],
  ] as const)('una falla técnica (%s) no concluye ni retira nada', async (error, keys) => {
    const w = await scheduled();
    w.clock.now = at('2026-12-31T10:30:00Z');
    await w.availability(fakeResolver()).run();
    w.clock.now = at('2027-01-02T10:30:00Z');
    const run = await w.availability(fakeResolver({ queue: [failure(error)] }), 8).run();
    expect(run.checked[0]).toMatchObject({ date: '2027-01-04', result: error, status: 'ok' });
    expect((await w.link(1)).availability).toMatchObject({
      status: 'ok',
      attempts: 1,
      lastReason: error,
    });
    expect(await w.store.get('TRACK', '2027-01-04')).not.toBeNull();
    expect(await w.events()).toHaveLength(1);
    expect(run.incidents.map((i) => i.key)).toEqual(keys);
    if (error === 'auth') {
      expect(run.incidents[0]).toMatchObject({ kind: 'link-check-failed', level: 'operational' });
    }
  });

  it('las caídas repetidas generan un aviso operativo y, cerca de la fecha, uno de decisión', async () => {
    const w = await scheduled();
    const resolver = fakeResolver({
      queue: [failure('outage'), failure('timeout'), failure('outage')],
    });
    w.clock.now = at('2027-01-02T11:00:00Z');
    await w.availability(resolver, 8).run();
    w.clock.now = at('2027-01-02T11:20:00Z');
    expect((await w.availability(resolver, 8).due()).map((c) => c.date)).toEqual(['2027-01-05']);
    w.clock.now = at('2027-01-02T11:55:00Z');
    expect((await w.availability(resolver, 8).due())[0]).toMatchObject({
      date: '2027-01-04',
      reason: 'retry',
    });
    await w.availability(resolver, 8).run();
    w.clock.now = at('2027-01-02T12:50:00Z');
    const run = await w.availability(resolver, 8).run();
    expect((await w.link(1)).availability).toMatchObject({ status: 'unknown', attempts: 3 });
    expect(run.incidents).toEqual([
      expect.objectContaining({
        key: 'link-unavailable#2027-01-04',
        level: 'decision',
        attempts: 3,
      }),
      expect.objectContaining({
        key: 'link-check-failed#outage',
        level: 'operational',
        dates: 1,
      }),
    ]);
  });

  it('un 429 deja un bloqueo compartido, corta la tanda y no se acorta', async () => {
    const w = await scheduled();
    w.clock.now = at('2027-01-02T10:30:00Z');
    const resolver = fakeResolver({ queue: [failure('rate-limited', 83_238_000)] });
    const run = await w.availability(resolver).run();
    expect(resolver.calls).toHaveLength(1);
    expect(run.pending).toHaveLength(1);
    expect(run.blockedUntil).toBe(new Date(w.clock.now.getTime() + 83_238_000).toISOString());
    expect((await w.link(1)).availability).toMatchObject({
      status: 'unknown',
      attempts: 1,
      lastReason: 'rate-limited',
    });

    // Otro proceso con las mismas credenciales tampoco llama mientras dure.
    const other = fakeResolver();
    w.clock.now = at('2027-01-02T20:00:00Z');
    expect((await w.availability(other).run()).requests).toBe(0);
    expect(other.calls).toEqual([]);

    // Un 429 tardío con una espera menor no lo acorta.
    const block = (await readSpotifyBlock(w.store))!;
    await extendSpotifyBlock(w.store, new Date(w.clock.now.getTime() + 60_000));
    expect(await readSpotifyBlock(w.store)).toEqual(block);
  });

  it('un 429 sin Retry-After bloquea la espera por defecto; con cero corta solo la tanda', async () => {
    const w = await scheduled();
    w.clock.now = at('2027-01-02T10:30:00Z');
    const run = await w.availability(fakeResolver({ queue: [failure('rate-limited')] })).run();
    expect(run.blockedUntil).toBe(
      new Date(w.clock.now.getTime() + DEFAULT_RETRY_AFTER_MS).toISOString(),
    );

    const v = await scheduled();
    v.clock.now = at('2027-01-02T10:30:00Z');
    const zero = await v.availability(fakeResolver({ queue: [failure('rate-limited', 0)] })).run();
    expect(zero.requests).toBe(1);
    expect(zero.pending.map((c) => c.date)).toEqual(['2027-01-05']);
    expect(zero.blockedUntil).toBeUndefined();
  });

  it('una resolución solo empieza si entra completa en el tope de solicitudes del tick', async () => {
    const w = await scheduled();
    w.clock.now = at('2027-01-02T10:30:00Z');
    // Tres solicitudes por canción (token y dos búsquedas): con 10 entra una sola (tope 8 cada una).
    const resolver = fakeResolver({ requests: 3 });
    const run = await w.availability(resolver, 10).run();
    expect(run.requests).toBe(3);
    expect(run.checked.map((c) => c.date)).toEqual(['2027-01-04']);
    expect(run.pending.map((c) => c.date)).toEqual(['2027-01-05']);
    expect(run.incidents).toEqual([]);
  });

  it('si el presupuesto se agota en medio de una resolución, la devuelve a pendientes', async () => {
    const w = await scheduled();
    w.clock.now = at('2027-01-02T10:30:00Z');
    const service = w.availability(fakeResolver({ requests: 3 }), 2);
    const run = await service.run();
    expect(run.requests).toBe(2);
    expect(run.checked).toEqual([]);
    expect(run.pending.map((c) => c.date)).toEqual(['2027-01-04', '2027-01-05']);
    expect((await w.link(1)).availability).toMatchObject({ attempts: 0, status: 'unknown' });
    expect((await w.link(1)).availability?.inFlight).toBeUndefined();
    const next = await w.availability(fakeResolver(), 2).run();
    expect(next.checked.map((c) => c.date)).toEqual(['2027-01-04']);
    expect(next.pending.map((c) => c.date)).toEqual(['2027-01-05']);
  });

  it('pasa las objeciones aceptadas al resolvedor y un cambio de identificación invalida el estado', async () => {
    const w = await scheduled();
    await putLink(w.store, 'rec_1', { identification: 'accepted', tolerate: ['duration-unknown'] });
    w.clock.now = at('2026-12-31T10:30:00Z');
    const resolver = fakeResolver({ queue: [notFound] });
    await w.availability(resolver).run();
    expect(resolver.calls[0]?.tolerate).toEqual(['duration-unknown']);
    expect((await w.link(1)).availability).toMatchObject({
      recordingId: 'rec_1',
      identification: 'accepted',
      tolerate: ['duration-unknown'],
      negatives: 1,
    });
    // Mati vuelve a verificar la grabación: la negativa anterior no cuenta para la nueva.
    const { availability } = await w.link(1);
    await putLink(w.store, 'rec_1', { identification: 'verified', availability });
    expect(availabilityOf(await w.link(1))).toBe('unknown');
    w.clock.now = at('2026-12-31T11:40:00Z');
    expect((await w.availability(resolver).due())[0]).toMatchObject({ reason: 'checkpoint-72h' });
  });

  it('descarta la respuesta si la identificación cambió mientras se resolvía', async () => {
    const w = await scheduled();
    w.clock.now = at('2026-12-31T10:30:00Z');
    const resolver = fakeResolver({ queue: [notFound] }, async () => {
      const item = await w.store.get('LINK', 'spotify#rec_1');
      await putLink(w.store, 'rec_1', {
        ...(item?.data as object),
        identification: 'accepted',
        tolerate: ['other-version'],
      });
    });
    const run = await w.availability(resolver).run();
    expect(run.checked[0]?.result).toBe('late');
    expect(availabilityOf(await w.link(1))).toBe('unknown');
    expect((await w.link(1)).availability?.negatives ?? 0).toBe(0);
  });

  it('dos procesos a la vez no repiten la resolución', async () => {
    const w = await scheduled();
    w.clock.now = at('2026-12-31T10:30:00Z');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const resolver = fakeResolver({}, () => gate);
    const both = Promise.all([w.availability(resolver).run(), w.availability(resolver).run()]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    const [a, b] = await both;
    expect(resolver.calls).toHaveLength(1);
    expect([...a.checked, ...b.checked].map((c) => c.result).sort()).toEqual([
      'available',
      'skipped',
    ]);
  });

  it('avisa cuando una fecha cercana no tiene enlace', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1, { link: false });
    await w.service.assign('2027-01-04', id);
    w.clock.now = at('2027-01-02T12:00:00Z');
    const resolver = fakeResolver();
    const run = await createAvailabilityService({
      store: w.store,
      catalog: w.catalog,
      resolver,
      now: () => w.clock.now,
    }).run();
    expect(resolver.calls).toEqual([]);
    expect(run.incidents).toEqual([
      expect.objectContaining({ key: 'link-unavailable#2027-01-04', level: 'decision' }),
    ]);
  });

  it('tolera un LINK legado con ID de pista: lo ignora y no lo copia al estado ni a los eventos', async () => {
    const w = await scheduled();
    const legacy = 'L'.repeat(22);
    await putLink(w.store, 'rec_1', {
      trackId: legacy,
      url: `https://example.invalid/${legacy}`,
      availability: { trackId: legacy, status: 'unavailable', negatives: 2, attempts: 0 },
    } as never);
    expect(isConfirmedUnavailable(await w.link(1))).toBe(false);
    w.clock.now = at('2026-12-31T10:30:00Z');
    const resolver = fakeResolver({ queue: [notFound] });
    await w.availability(resolver).run();
    expect(JSON.stringify(resolver.calls)).not.toContain(legacy);
    const { availability } = await w.link(1);
    expect(availability).toEqual({
      recordingId: 'rec_1',
      identification: 'verified',
      tolerate: [],
      status: 'unknown',
      checkedAt: '2026-12-31T10:30:00.000Z',
      attemptedAt: '2026-12-31T10:30:00.000Z',
      negatives: 1,
      negativeSince: '2026-12-31T10:30:00.000Z',
      attempts: 0,
      lastReason: 'not-found',
    });
    expect(JSON.stringify(await w.events())).not.toContain(legacy);
  });

  it('nada de lo que escribe ni de lo que devuelve lleva IDs ni URL de Spotify', async () => {
    const w = await scheduled();
    const written = recordWrites(w.store);
    const steps: [string, Resolution[]][] = [
      ['2026-12-31T10:30:00Z', [available(1)]],
      ['2027-01-01T10:30:00Z', [notFound]],
      ['2027-01-01T11:40:00Z', [notPlayable]],
      ['2027-01-02T10:30:00Z', [ambiguous, failure('rate-limited', 1_000)]],
      ['2027-01-02T11:30:00Z', [available(2), failure('auth')]],
    ];
    const runs: unknown[] = [];
    for (const [now, queue] of steps) {
      w.clock.now = at(now);
      runs.push(await w.availability(fakeResolver({ queue })).run());
    }
    expect(written.length).toBeGreaterThan(5);
    expectNoSpotify(written);
    expectNoSpotify(w.store.snapshot());
    expectNoSpotify(runs);
  });
});

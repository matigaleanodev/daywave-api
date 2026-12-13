import { describe, expect, it } from 'vitest';
import {
  applyResult,
  availabilityOf,
  createAvailabilityService,
  dueReason,
  extendSpotifyBlock,
  isConfirmedUnavailable,
  readSpotifyBlock,
  visibleFrom,
  type LinkWithAvailability,
} from '../../src/editorial/availability.ts';
import type { EditorialEvent } from '../../src/editorial/types.ts';
import { createClientCredentialsProvider } from '../../src/spotify/auth.ts';
import {
  createSpotifyAvailabilityProbe,
  type AvailabilityProbe,
  type ProbeResult,
} from '../../src/spotify/availability-probe.ts';
import { spotify, work, world } from '../support/editorial.ts';

// Sonda simulada: ninguna prueba llama a Spotify.
function fakeProbe(...results: ProbeResult[]) {
  const calls: string[] = [];
  const probe: AvailabilityProbe & { calls: string[] } = {
    calls,
    async check(trackId, scope) {
      scope?.beforeRequest();
      calls.push(trackId);
      return results.shift() ?? { kind: 'ok', relinked: false };
    },
  };
  return probe;
}

const at = (iso: string) => new Date(iso);
const H = 3_600_000;

/** Dos fechas asignadas: 4 y 5 de enero, cada una con su enlace. */
async function scheduled() {
  const w = world([work(1), work(2), work(3)]);
  const first = await w.approved(1);
  const second = await w.approved(2);
  await w.service.assign('2027-01-04', first);
  await w.service.assign('2027-01-05', second);
  let ids = 0;
  const availability = (probe: AvailabilityProbe, maxRequests?: number) =>
    createAvailabilityService({
      store: w.store,
      probe,
      now: () => w.clock.now,
      newId: () => `id${(ids += 1)}`,
      ...(maxRequests !== undefined && { maxRequests }),
    });
  const link = async (n: number) =>
    (await w.store.get('LINK', `spotify#rec_${n}`))?.data as LinkWithAvailability;
  return { ...w, first, second, availability, link };
}

describe('dueReason', () => {
  const link: LinkWithAvailability = {
    trackId: spotify(1),
    url: 'u',
    linkedAt: '2026-12-01T00:00:00Z',
  };
  const date = '2027-01-04';
  const start = visibleFrom(date);

  it('la fecha empieza a verse en UTC+14, el día anterior a las 10:00 UTC', () => {
    expect(new Date(start).toISOString()).toBe('2027-01-03T10:00:00.000Z');
  });

  it('toca a las 72 h y a las 24 h antes de verse, y nunca después', () => {
    expect(dueReason(date, link, start - 73 * H)).toBeUndefined();
    expect(dueReason(date, link, start - 72 * H)).toBe('checkpoint-72h');
    expect(dueReason(date, link, start - 10 * H)).toBe('checkpoint-24h');
    expect(dueReason(date, link, start)).toBeUndefined();
    const checked = {
      ...link,
      availability: {
        trackId: link.trackId,
        status: 'ok' as const,
        checkedAt: new Date(start - 70 * H).toISOString(),
        negatives: 0,
        attempts: 0,
      },
    };
    expect(dueReason(date, checked, start - 30 * H)).toBeUndefined();
    expect(dueReason(date, checked, start - 24 * H)).toBe('checkpoint-24h');
  });

  it('lo comprobado para otra pista no cuenta', () => {
    const relinked = {
      ...link,
      availability: {
        trackId: spotify(9),
        status: 'unavailable' as const,
        checkedAt: new Date(start - 70 * H).toISOString(),
        negatives: 2,
        attempts: 0,
      },
    };
    expect(availabilityOf(relinked)).toBe('unknown');
    expect(dueReason(date, relinked, start - 30 * H)).toBe('checkpoint-72h');
  });
});

describe('applyResult', () => {
  const t0 = '2027-01-01T10:00:00.000Z';
  const plus = (ms: number) => new Date(Date.parse(t0) + ms).toISOString();
  const negative: ProbeResult = { kind: 'negative', reason: 'not-found' };

  it('dos negativas separadas al menos una hora confirman que no está disponible', () => {
    const one = applyResult(undefined, 'T', negative, t0);
    expect(one).toMatchObject({ status: 'unknown', negatives: 1, negativeSince: t0 });
    const soon = applyResult(one, 'T', negative, plus(30 * 60_000));
    expect(soon).toMatchObject({ status: 'unknown', negatives: 1 });
    const later = applyResult(soon, 'T', negative, plus(H));
    expect(later).toMatchObject({ status: 'unavailable', negatives: 2 });
  });

  it('una respuesta buena borra las negativas y lo no concluyente no cambia el estado', () => {
    const one = applyResult(undefined, 'T', negative, t0);
    const ok = applyResult(one, 'T', { kind: 'ok', relinked: false }, plus(H));
    expect(ok).toMatchObject({ status: 'ok', negatives: 0, attempts: 0 });
    const timeout = applyResult(ok, 'T', { kind: 'inconclusive', reason: 'timeout' }, plus(2 * H));
    expect(timeout).toMatchObject({
      status: 'ok',
      attempts: 1,
      lastReason: 'timeout',
      checkedAt: plus(H),
    });
    const limited = applyResult(
      timeout,
      'T',
      { kind: 'rate-limited', retryAfterMs: 1000 },
      plus(3 * H),
    );
    expect(limited).toMatchObject({ status: 'ok', attempts: 2, lastReason: 'rate-limited' });
  });
});

describe('createAvailabilityService', () => {
  it('comprueba cada fecha en sus puntos de control, lo más cercano primero', async () => {
    const w = await scheduled();
    w.clock.now = at('2026-12-31T10:30:00Z');
    const probe = fakeProbe();
    expect((await w.availability(probe).due()).map((c) => [c.date, c.reason])).toEqual([
      ['2027-01-04', 'checkpoint-72h'],
    ]);
    const run = await w.availability(probe).run();
    expect(run.requests).toBe(1);
    expect(probe.calls).toEqual([spotify(1)]);
    expect(availabilityOf(await w.link(1))).toBe('ok');
    expect((await w.availability(probe).run()).requests).toBe(0);

    w.clock.now = at('2027-01-02T10:30:00Z');
    expect((await w.availability(probe).due()).map((c) => [c.date, c.reason])).toEqual([
      ['2027-01-04', 'checkpoint-24h'],
      ['2027-01-05', 'checkpoint-72h'],
    ]);
  });

  it('confirma la caída con una segunda negativa una hora después y avisa', async () => {
    const w = await scheduled();
    const negative: ProbeResult = { kind: 'negative', reason: 'not-playable' };
    const probe = fakeProbe(negative, negative);
    w.clock.now = at('2026-12-31T10:30:00Z');
    await w.availability(probe).run();
    expect(isConfirmedUnavailable(await w.link(1))).toBe(false);
    expect(await w.store.get('TRACK', '2027-01-04')).not.toBeNull();

    w.clock.now = at('2026-12-31T11:00:00Z');
    expect(await w.availability(probe).due()).toEqual([]);

    w.clock.now = at('2026-12-31T11:40:00Z');
    const run = await w.availability(probe).run();
    expect(run.checked[0]).toMatchObject({ reason: 'confirmation', status: 'unavailable' });
    expect(isConfirmedUnavailable(await w.link(1))).toBe(true);
    expect(await w.store.get('TRACK', '2027-01-04')).toBeNull();
    expect(run.incidents).toEqual([
      expect.objectContaining({
        key: 'link-unavailable#2027-01-04',
        level: 'operational',
        status: 'unavailable',
      }),
    ]);
    const events = (await w.store.list('EVENT#2026'))
      .map((i) => i.data as EditorialEvent)
      .filter((e) => e.action === 'availability-checked');
    expect(events.map((e) => e.date)).toEqual(['2027-01-04', '2027-01-04']);
    expect(JSON.stringify(events)).not.toContain(spotify(1));
    await w.service.link('rec_1', spotify(1));
    expect(isConfirmedUnavailable(await w.link(1))).toBe(true);
    expect(await w.store.get('TRACK', '2027-01-04')).toBeNull();
  });

  it('un 429 deja un bloqueo compartido, corta la tanda y no se acorta', async () => {
    const w = await scheduled();
    w.clock.now = at('2027-01-02T10:30:00Z');
    const probe = fakeProbe({ kind: 'rate-limited', retryAfterMs: 83_238_000 });
    const run = await w.availability(probe).run();
    expect(probe.calls).toHaveLength(1);
    expect(run.pending).toHaveLength(1);
    expect(run.blockedUntil).toBe(new Date(w.clock.now.getTime() + 83_238_000).toISOString());
    expect((await w.link(1)).availability).toMatchObject({
      status: 'unknown',
      attempts: 1,
      lastReason: 'rate-limited',
    });

    // Otro proceso con las mismas credenciales tampoco llama mientras dure.
    const other = fakeProbe();
    w.clock.now = at('2027-01-02T20:00:00Z');
    expect((await w.availability(other).run()).requests).toBe(0);
    expect(other.calls).toEqual([]);

    // Un 429 tardío con una espera menor no lo acorta.
    const block = (await readSpotifyBlock(w.store))!;
    await extendSpotifyBlock(w.store, new Date(w.clock.now.getTime() + 60_000));
    expect(await readSpotifyBlock(w.store)).toEqual(block);
  });

  it('un 429 con Retry-After cero corta la tanda actual', async () => {
    const w = await scheduled();
    w.clock.now = at('2027-01-02T10:30:00Z');
    const probe = fakeProbe({ kind: 'rate-limited', retryAfterMs: 0 });
    const run = await w.availability(probe).run();
    expect(run.requests).toBe(1);
    expect(run.pending.map((c) => c.date)).toEqual(['2027-01-05']);
    expect(run.blockedUntil).toBeUndefined();
  });

  it('respeta el presupuesto de pedidos por tanda', async () => {
    const w = await scheduled();
    w.clock.now = at('2027-01-02T10:30:00Z');
    const probe = fakeProbe();
    const run = await w.availability(probe, 1).run();
    expect(run.requests).toBe(1);
    expect(run.pending.map((c) => c.date)).toEqual(['2027-01-05']);
  });

  it('un token cuenta para la tanda y el GET pendiente se puede reanudar', async () => {
    const w = await scheduled();
    w.clock.now = at('2027-01-02T10:30:00Z');
    const calls: string[] = [];
    const tokens = createClientCredentialsProvider({
      clientId: 'synthetic',
      clientSecret: 'synthetic',
      http: {
        fetch: async () => {
          calls.push('token');
          return Response.json({ access_token: 'synthetic', expires_in: 3600 });
        },
      },
    });
    const probe = createSpotifyAvailabilityProbe({
      tokens,
      fetch: async (url) => {
        calls.push(String(url));
        return Response.json({ id: spotify(1), is_playable: true });
      },
    });
    const service = w.availability(probe, 1);
    const run = await service.run();
    expect(run.requests).toBe(1);
    expect(run.pending.map((c) => c.date)).toEqual(['2027-01-04', '2027-01-05']);
    expect(calls).toEqual(['token']);
    expect((await w.link(1)).availability).toMatchObject({ attempts: 0 });
    expect((await w.link(1)).availability?.inFlight).toBeUndefined();

    expect((await service.run()).checked.map((c) => c.date)).toEqual(['2027-01-04']);
    expect(calls).toEqual(['token', expect.stringContaining(spotify(1))]);
  });

  it('reintenta lo no concluyente con separación y avisa si sigue sin saberse cerca de la fecha', async () => {
    const w = await scheduled();
    const timeout: ProbeResult = { kind: 'inconclusive', reason: 'timeout' };
    const probe = fakeProbe(timeout, timeout, timeout);
    w.clock.now = at('2027-01-02T11:00:00Z');
    await w.availability(probe, 1).run();
    w.clock.now = at('2027-01-02T11:20:00Z');
    expect((await w.availability(probe, 1).due()).map((c) => c.date)).toEqual(['2027-01-05']);
    w.clock.now = at('2027-01-02T11:55:00Z');
    expect((await w.availability(probe, 1).due())[0]).toMatchObject({
      date: '2027-01-04',
      reason: 'retry',
    });
    await w.availability(probe, 1).run();
    w.clock.now = at('2027-01-02T12:50:00Z');
    const run = await w.availability(probe, 1).run();
    expect((await w.link(1)).availability).toMatchObject({ status: 'unknown', attempts: 3 });
    expect(run.incidents).toEqual([
      expect.objectContaining({
        key: 'link-unavailable#2027-01-04',
        level: 'decision',
        attempts: 3,
      }),
    ]);
  });

  it('descarta la respuesta si el enlace cambió mientras se comprobaba', async () => {
    const w = await scheduled();
    w.clock.now = at('2026-12-31T10:30:00Z');
    const probe: AvailabilityProbe = {
      async check() {
        await w.service.link('rec_1', spotify(7));
        return { kind: 'negative', reason: 'not-found' };
      },
    };
    const run = await w.availability(probe).run();
    expect(run.checked[0]?.result).toBe('late');
    const link = await w.link(1);
    expect(link.trackId).toBe(spotify(7));
    expect(availabilityOf(link)).toBe('unknown');
  });

  it('dos procesos a la vez no repiten el pedido', async () => {
    const w = await scheduled();
    w.clock.now = at('2026-12-31T10:30:00Z');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const calls: string[] = [];
    const probe: AvailabilityProbe = {
      async check(trackId) {
        calls.push(trackId);
        await gate;
        return { kind: 'ok', relinked: false };
      },
    };
    const both = Promise.all([w.availability(probe).run(), w.availability(probe).run()]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    const [a, b] = await both;
    expect(calls).toHaveLength(1);
    expect([...a.checked, ...b.checked].map((c) => c.result).sort()).toEqual(['ok', 'skipped']);
  });

  it('avisa cuando una fecha cercana no tiene enlace', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1, { link: false });
    await w.service.assign('2027-01-04', id);
    w.clock.now = at('2027-01-02T12:00:00Z');
    const probe = fakeProbe();
    const run = await createAvailabilityService({
      store: w.store,
      probe,
      now: () => w.clock.now,
    }).run();
    expect(probe.calls).toEqual([]);
    expect(run.incidents).toEqual([
      expect.objectContaining({ key: 'link-unavailable#2027-01-04', level: 'decision' }),
    ]);
  });
});

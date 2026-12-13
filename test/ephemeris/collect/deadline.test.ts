/**
 * Plazos de las fuentes con proveedores colgados: reloj virtual y fetch falso, sin red.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryCatalogRepository } from '../../../src/catalog/in-memory-repository.ts';
import { readCollectionStatus } from '../../../src/ephemeris/collect/collector.ts';
import { recheckEphemeris } from '../../../src/ephemeris/collect/recheck.ts';
import {
  createCollectorSourcePool,
  createCollectorSources,
} from '../../../src/ephemeris/collect/sources.ts';
import { createCollectStep } from '../../../src/ephemeris/collect/step.ts';
import { ephemerisId, identityOf } from '../../../src/ephemeris/model.ts';
import { InMemoryEditorialStore } from '../../../src/editorial/store.ts';
import type { TickContext } from '../../../src/editorial/tick.ts';
import { createTimeBudget } from '../../../src/shared/time-budget.ts';
import { makeEphemeris } from '../../support/ephemeris.ts';
import { catalogArtist, catalogWork } from './fixtures/catalog.ts';
import { MB_PERSON } from './fixtures/source-fakes.ts';

const START = new Date('2026-12-13T09:00:00.000Z');
const CONTACT = 'contacto@example.test';
/** Tolerancia: el corte llega por un temporizador, no por el reloj del proveedor. */
const EPSILON_MS = 50;

/** Proveedor colgado que ni siquiera escucha la señal de cancelación. */
const deaf: typeof fetch = () => new Promise<Response>(() => {});

const mbPerson = () =>
  new Response(JSON.stringify({ id: MB_PERSON, type: 'Person' }), {
    headers: { 'content-type': 'application/json' },
  });

/** Corre la promesa con el reloj virtual y devuelve cuándo terminó (o `undefined`). */
async function finishTime<T>(promise: Promise<T>, horizonMs = 120_000) {
  let doneAt: number | undefined;
  let value: T | undefined;
  void promise.then((v) => {
    doneAt = Date.now();
    value = v;
  });
  await vi.advanceTimersByTimeAsync(horizonMs);
  return { doneAt, value };
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('fuentes con plazo', () => {
  it('un pedido colgado que empieza cerca del plazo vuelve a más tardar en el plazo', async () => {
    const deadline = Date.now() + 2_000;
    const sources = createCollectorSources(CONTACT, deadline, { fetch: deaf });
    const { doneAt, value } = await finishTime(sources.musicbrainz.artistLifeSpan(MB_PERSON));
    expect(doneAt).toBeDefined();
    expect(doneAt!).toBeLessThanOrEqual(deadline + EPSILON_MS);
    expect(value?.status).toBe('error');
    expect(sources.exhausted?.()).toBe(true);
  });

  it('cada intento dura como máximo el timeout de la política aunque sobre plazo', async () => {
    const started: number[] = [];
    const sources = createCollectorSources(CONTACT, Date.now() + 100_000, {
      fetch: (input, init) => {
        started.push(Date.now());
        return deaf(input, init);
      },
    });
    const { doneAt } = await finishTime(sources.musicbrainz.artistLifeSpan(MB_PERSON));
    expect(started).toHaveLength(2);
    // Dos intentos de 8 s, un respiro de reintento y la cola del host.
    expect(doneAt! - START.getTime()).toBeLessThanOrEqual(2 * 8_000 + 2_000 + 1_100);
  });

  it('un cuerpo de respuesta que no termina también se corta en el plazo', async () => {
    const deadline = Date.now() + 3_000;
    const sources = createCollectorSources(CONTACT, deadline, {
      fetch: () =>
        Promise.resolve(new Response(new ReadableStream({ pull: () => new Promise(() => {}) }))),
    });
    const { doneAt, value } = await finishTime(sources.musicbrainz.artistLifeSpan(MB_PERSON));
    expect(doneAt!).toBeLessThanOrEqual(deadline + EPSILON_MS);
    expect(value?.status).toBe('error');
  });

  it('sin tiempo para un intento útil no pide nada', async () => {
    const calls: string[] = [];
    const sources = createCollectorSources(CONTACT, Date.now() + 500, {
      fetch: (input) => {
        calls.push(String(input));
        return Promise.resolve(mbPerson());
      },
    });
    const { value } = await finishTime(sources.musicbrainz.artistLifeSpan(MB_PERSON));
    expect(value?.status).toBe('error');
    expect(calls).toHaveLength(0);
  });

  it('no duerme un reintento que no termina antes del plazo ni lo envía', async () => {
    const calls: number[] = [];
    const deadline = Date.now() + 1_400;
    const sources = createCollectorSources(CONTACT, deadline, {
      fetch: () => {
        calls.push(Date.now());
        return Promise.resolve(new Response('caído', { status: 503 }));
      },
    });
    const { doneAt, value } = await finishTime(sources.musicbrainz.artistLifeSpan(MB_PERSON));
    expect(value?.status).toBe('error');
    expect(calls).toHaveLength(1);
    expect(doneAt!).toBeLessThan(deadline);
  });
});

describe('fuentes compartidas en un tick', () => {
  it('dos chequeos con plazos distintos respetan la misma cola por host', async () => {
    const sent: number[] = [];
    const pool = createCollectorSourcePool(CONTACT, {
      fetch: () => {
        sent.push(Date.now());
        return Promise.resolve(mbPerson());
      },
    });
    const first = pool.until(Date.now() + 10_000);
    await finishTime(first.musicbrainz.artistLifeSpan(MB_PERSON), 0);
    const second = pool.until(Date.now() + 10_000);
    const { value } = await finishTime(second.musicbrainz.artistLifeSpan(MB_PERSON), 5_000);
    expect(value?.status).toBe('ok');
    expect(sent).toHaveLength(2);
    expect(sent[1]! - sent[0]!).toBeGreaterThanOrEqual(1_100);
  });

  it('dos pedidos simultáneos al mismo host no salen juntos', async () => {
    const sent: number[] = [];
    const pool = createCollectorSourcePool(CONTACT, {
      fetch: () => {
        sent.push(Date.now());
        return Promise.resolve(mbPerson());
      },
    });
    const sources = pool.until(Date.now() + 10_000);
    await finishTime(
      Promise.all([
        sources.musicbrainz.artistLifeSpan(MB_PERSON),
        sources.musicbrainz.artistLifeSpan(MB_PERSON),
        sources.musicbrainz.artistLifeSpan(MB_PERSON),
      ]),
      10_000,
    );
    expect(sent).toHaveLength(3);
    expect(sent[1]! - sent[0]!).toBeGreaterThanOrEqual(1_100);
    expect(sent[2]! - sent[1]!).toBeGreaterThanOrEqual(1_100);
  });
});

describe('reverificación acotada de la API administrativa', () => {
  it('con proveedores colgados termina dentro de los 10 s prometidos', async () => {
    const identity = identityOf({ kind: 'birth', artistId: 'art_a' });
    const eph = makeEphemeris({
      id: ephemerisId(identity),
      identity,
      kind: 'birth',
      month: 3,
      day: 12,
      year: 1962,
      status: 'verified',
      entities: { artistIds: ['art_a'], workIds: [], musicbrainz: [MB_PERSON], wikidata: [] },
    });
    const catalog = new InMemoryCatalogRepository({
      works: [catalogWork({ id: 'wrk_1' })],
      artists: [catalogArtist({ id: 'art_a' })],
      xrefs: {},
    });
    const deadline = Date.now() + 10_000;
    const { doneAt, value } = await finishTime(
      recheckEphemeris(eph, {
        catalog,
        sources: createCollectorSources(CONTACT, deadline, { fetch: deaf }),
      }),
    );
    expect(doneAt!).toBeLessThanOrEqual(deadline + EPSILON_MS);
    expect(value).toMatchObject({ outcome: 'unavailable' });
  });
});

describe('paso de recopilación con proveedores colgados', () => {
  it('termina antes de la reserva del tick y no lo registra como caída', async () => {
    const mbid = (n: number) => `11111111-2222-3333-4444-${String(n).padStart(12, '0')}`;
    const artists = [1, 2, 3].map((n) =>
      catalogArtist({
        id: `art_00${n}`,
        mbid: { value: mbid(n), source: 'musicbrainz', retrievedAt: '', confidence: 'high' },
      }),
    );
    const works = artists.map((artist) => {
      const work = catalogWork(
        { id: `wrk_${artist.id}`, artistIds: [artist.id] },
        { observed: {} },
      );
      delete work.mbWorkId;
      delete work.recordings[0]!.mbid;
      return work;
    });
    const store = new InMemoryEditorialStore();
    const pool = createCollectorSourcePool(CONTACT, { fetch: deaf });
    const step = createCollectStep({
      store,
      catalog: new InMemoryCatalogRepository({ works, artists, xrefs: {} }),
      listEphemerides: () => Promise.resolve([]),
      ingest: () => Promise.resolve({ items: [] }),
      sourcesUntil: (deadlineMs) => pool.until(deadlineMs),
    });
    const reserveMs = 30_000;
    const hardDeadline = Date.now() + 50_000;
    const ctx = {
      now: START,
      tickId: 'tick_1',
      budget: createTimeBudget({ deadlineMs: hardDeadline, reserveMs }),
      alerts: {} as TickContext['alerts'],
      log: () => {},
    } as TickContext;
    const { doneAt, value } = await finishTime(step(ctx));
    expect(doneAt).toBeDefined();
    // Las fuentes cortan 10 s antes de la reserva: queda entera para avisos y candado.
    expect(doneAt!).toBeLessThanOrEqual(hardDeadline - reserveMs - 10_000 + EPSILON_MS);
    expect(value).toMatchObject({ status: 'partial', more: true });
    expect((await readCollectionStatus(store, START))?.retryAfter).toBeUndefined();
  });
});

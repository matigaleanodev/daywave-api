import { describe, expect, it } from 'vitest';
import { InMemoryCatalogRepository } from '../../../src/catalog/in-memory-repository.ts';
import { createCollectorSources } from '../../../src/ephemeris/collect/sources.ts';
import { createCollectStep, SOURCES_MARGIN_MS } from '../../../src/ephemeris/collect/step.ts';
import { InMemoryEditorialStore } from '../../../src/editorial/store.ts';
import type { TickContext } from '../../../src/editorial/tick.ts';
import { createTimeBudget } from '../../../src/shared/time-budget.ts';
import { catalogArtist, catalogWork } from './fixtures/catalog.ts';
import { fakeSources, wdDate } from './fixtures/fake-sources.ts';
import { MB_PERSON } from './fixtures/source-fakes.ts';

const NOW = new Date('2026-12-13T09:00:00.000Z');

function context(remainingMs = 200_000) {
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const ctx = {
    now: NOW,
    tickId: 'tick_1',
    budget: createTimeBudget({
      deadlineMs: NOW.getTime() + remainingMs,
      reserveMs: 0,
      now: () => NOW.getTime(),
    }),
    alerts: {} as TickContext['alerts'],
    log: (event: string, fields?: Record<string, unknown>) => logs.push({ event, fields }),
  } as TickContext;
  return { ctx, logs };
}

describe('paso del tick de recopilación', () => {
  it('corre la recopilación con fuentes acotadas al tiempo del tick y registra solo contadores', async () => {
    const work = catalogWork({ id: 'wrk_1' }, { observed: {} });
    delete work.mbWorkId;
    delete work.recordings[0]!.mbid;
    const catalog = new InMemoryCatalogRepository({
      works: [work],
      artists: [catalogArtist({ id: 'art_a' })],
      xrefs: {},
    });
    const { sources } = fakeSources({
      lifeSpans: { [MB_PERSON]: { mbid: MB_PERSON, type: 'Person', begin: '1962-03-12' } },
      wikidata: {
        [MB_PERSON]: {
          items: ['Q100'],
          statements: [wdDate('Q100', 'P569', '+1962-03-12T00:00:00Z')],
        },
      },
    });
    const deadlines: number[] = [];
    const step = createCollectStep({
      store: new InMemoryEditorialStore(),
      catalog,
      listEphemerides: () => Promise.resolve([]),
      ingest: () => Promise.resolve({ items: [] }),
      sourcesUntil: (deadlineMs) => {
        deadlines.push(deadlineMs);
        return sources;
      },
      clock: () => NOW.getTime(),
    });
    const { ctx, logs } = context();
    const result = await step(ctx);
    expect(result).toMatchObject({ status: 'ok', more: false, counts: { queried: 1 } });
    expect(deadlines[0]).toBeLessThan(NOW.getTime() + 200_000);
    expect(logs).toEqual([{ event: 'ephemeris-collect', fields: expect.any(Object) }]);
    expect(JSON.stringify(logs)).not.toMatch(/Artista|Canción|Nacimiento/);
  });
});

describe('fuentes acotadas para el tick', () => {
  it('identifican a Daywave y dejan de pedir al vencer el plazo', async () => {
    let time = 0;
    const seen: { url: string; agent: string | null }[] = [];
    const sources = createCollectorSources('contacto@example.test', 5_000, {
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
      fetch: async (input, init) => {
        seen.push({
          url: String(input),
          agent: new Headers(init?.headers).get('user-agent'),
        });
        time += 1_000;
        return new Response(JSON.stringify({ id: MB_PERSON, type: 'Person' }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const first = await sources.musicbrainz.artistLifeSpan(MB_PERSON);
    expect(first.status).toBe('ok');
    expect(seen[0]?.agent).toContain('contacto@example.test');
    time = 10_000;
    const late = await sources.musicbrainz.artistLifeSpan(MB_PERSON);
    expect(late.status).toBe('error');
    expect(seen).toHaveLength(1);
  });
});

describe('plazo de las fuentes dentro del tick', () => {
  it('deja libre la reserva del tick y además el margen para guardar el avance', async () => {
    const deadlines: number[] = [];
    const step = createCollectStep({
      store: new InMemoryEditorialStore(),
      catalog: new InMemoryCatalogRepository({ works: [], artists: [], xrefs: {} }),
      listEphemerides: () => Promise.resolve([]),
      ingest: () => Promise.resolve({ items: [] }),
      sourcesUntil: (deadlineMs) => {
        deadlines.push(deadlineMs);
        return fakeSources({}).sources;
      },
      clock: () => NOW.getTime(),
    });
    const { ctx } = context();
    ctx.budget = createTimeBudget({
      deadlineMs: NOW.getTime() + 200_000,
      reserveMs: 30_000,
      now: () => NOW.getTime(),
    });
    await step(ctx);
    expect(deadlines[0]).toBe(NOW.getTime() + 200_000 - 30_000 - SOURCES_MARGIN_MS);
  });
});

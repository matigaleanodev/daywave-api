import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAlertService } from '../../src/editorial/alerts.ts';
import { InMemoryEditorialStore, type Item } from '../../src/editorial/store.ts';
import {
  TICK_CONFIG,
  type EditorialTickStep,
  type TickDependencies,
} from '../../src/editorial/tick.ts';
import {
  createEditorialTickDependencies,
  lazySpotifyTokens,
  TICK_LOCK_TTL_MS,
} from '../../src/jobs/editorial-dependencies.ts';
import { createEditorialHandler, jsonLog } from '../../src/jobs/editorial-handler.ts';
import { createTimeBudget } from '../../src/shared/time-budget.ts';
import { EDITORIAL_MARKER } from '../../src/tracks/legacy-guard.ts';

const NOW = new Date('2027-01-09T23:00:00Z');
const active: Item[] = [
  { ...EDITORIAL_MARKER, version: 1, data: {} },
  { ...TICK_CONFIG, version: 1, data: { enabled: true, actor: 'mati', reason: 'x', at: 'x' } },
];
const context = { getRemainingTimeInMillis: () => 300_000 };

function deps(
  items: Item[],
  steps: EditorialTickStep[] = [],
  publish = vi.fn(() => Promise.resolve()),
) {
  const store = new InMemoryEditorialStore(items);
  return (_: unknown, log: NonNullable<TickDependencies['log']>): TickDependencies => ({
    store,
    alerts: createAlertService({ store, now: () => NOW }),
    notifier: { publish },
    steps,
    budget: createTimeBudget({ deadlineMs: Date.now() + 300_000, reserveMs: 30_000 }),
    lockTtlMs: TICK_LOCK_TTL_MS,
    now: () => NOW,
    log,
  });
}

afterEach(() => vi.restoreAllMocks());

describe('Lambda del tick editorial', () => {
  it('sin modelo editorial termina sin hacer nada', async () => {
    const records: Record<string, unknown>[] = [];
    const handler = createEditorialHandler(deps([]), (r) => records.push(r));
    expect(await handler({ scheduledTime: '2027-01-09T23:00:00Z' }, context)).toMatchObject({
      status: 'inactive',
      steps: [],
    });
    expect(records).toEqual([
      expect.objectContaining({ event: 'tick.finished', status: 'inactive' }),
    ]);
  });

  it('un tick fallido lanza un error genérico para la alarma, después de avisar', async () => {
    const publish = vi.fn(() => Promise.resolve());
    const failing: EditorialTickStep = {
      name: 'close',
      run: () => Promise.reject(new Error('Título de una canción futura')),
    };
    const records: Record<string, unknown>[] = [];
    const handler = createEditorialHandler(deps(active, [failing], publish), (r) =>
      records.push(r),
    );
    await expect(handler(undefined, context)).resolves.toMatchObject({ status: 'failed' });
    expect(publish).toHaveBeenCalledOnce();
    expect(JSON.stringify(records)).not.toContain('Título');
  });

  it('un error antes de los pasos se registra solo por nombre', async () => {
    const records: Record<string, unknown>[] = [];
    const handler = createEditorialHandler(
      () => {
        throw new RangeError('secreto');
      },
      (r) => records.push(r),
    );
    await expect(handler({}, context)).rejects.toThrow('Editorial tick failed');
    expect(records).toEqual([
      { event: 'tick.error', tickId: 'none', scheduledTime: 'manual', error: 'RangeError' },
    ]);
  });

  it('completa y resume los pasos', async () => {
    const ok: EditorialTickStep = { name: 'bank', run: () => Promise.resolve({ status: 'ok' }) };
    const handler = createEditorialHandler(deps(active, [ok]), () => {});
    expect(await handler({}, context)).toMatchObject({
      status: 'completed',
      steps: [{ name: 'bank', status: 'ok' }],
    });
  });

  it('el log es JSON de una línea y los errores van a stderr', () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    jsonLog({ event: 'tick.finished', tickId: 't', status: 'completed' });
    jsonLog({ event: 'step.failed', tickId: 't', step: 'close', error: 'Error' });
    expect(JSON.parse(out.mock.calls[0]![0] as string)).toEqual({
      source: 'editorial-tick',
      event: 'tick.finished',
      tickId: 't',
      status: 'completed',
    });
    expect(err).toHaveBeenCalledOnce();
  });

  it('exige la tabla y el tópico, y reparte el tiempo de la invocación', () => {
    const remaining = { remainingMs: () => 200_000 };
    expect(() => createEditorialTickDependencies({}, remaining, () => {})).toThrow(
      'Missing editorial tick configuration',
    );
    const built = createEditorialTickDependencies(
      {
        TRACKS_TABLE_NAME: 'tracks365-tracks',
        ALERTS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:tracks365-editorial-alerts',
        SSM_PARAMETER_PREFIX: '/tracks365/',
        AWS_REGION: 'us-east-1',
        DAYWAVE_CONTACT: 'https://github.com/example/daywave-api',
      },
      remaining,
      () => {},
    );
    expect(built.lockTtlMs).toBeGreaterThan(300_000);
    expect(built.budget.remainingMs()).toBeGreaterThan(190_000);
    expect(built.budget.remainingMs()).toBeLessThanOrEqual(200_000);
    expect(built.steps.map((s) => s.name)).toEqual([
      'reverify',
      'close',
      'revalidate',
      'contingency',
      'availability',
      'bank',
      'reserve',
      'collect',
      'curate',
    ]);
    // La disponibilidad corre antes de la contingencia pero no la condiciona: si Spotify falla,
    // la contingencia sigue con lo ya confirmado. El banco repone después de la contingencia.
    expect(Object.fromEntries(built.steps.map((s) => [s.name, s.requires ?? []]))).toEqual({
      reverify: [],
      close: [],
      revalidate: [],
      availability: [],
      contingency: ['revalidate'],
      bank: ['contingency'],
      reserve: [],
      collect: [],
      curate: [],
    });
  });

  it('sin DAYWAVE_CONTACT no recopila efemérides y la reverificación no consulta fuentes', () => {
    const built = createEditorialTickDependencies(
      {
        TRACKS_TABLE_NAME: 'tracks365-tracks',
        ALERTS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:tracks365-editorial-alerts',
        SSM_PARAMETER_PREFIX: '/tracks365/',
        AWS_REGION: 'us-east-1',
      },
      { remainingMs: () => 200_000 },
      () => {},
    );
    const names = built.steps.map((s) => s.name);
    expect(names).toContain('reverify');
    expect(names).not.toContain('collect');
  });

  it('sin el prefijo de Parameter Store no arma el tick', () => {
    expect(() =>
      createEditorialTickDependencies(
        {
          TRACKS_TABLE_NAME: 'tracks365-tracks',
          ALERTS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:tracks365-editorial-alerts',
        },
        { remainingMs: () => 1000 },
        () => {},
      ),
    ).toThrow('Missing editorial tick configuration');
  });

  it('reserva tiempo antes de leer las credenciales de Spotify y limita la lectura', async () => {
    const reads: AbortSignal[] = [];
    const parameters = {
      async getMany(names: readonly string[], signal?: AbortSignal) {
        if (signal) reads.push(signal);
        return new Map(names.map((name) => [name, 'synthetic']));
      },
      put: () => Promise.reject(new Error('no')),
    };
    const tokens = lazySpotifyTokens({
      parameters,
      prefix: '/tracks365',
      create: () => ({ getAccessToken: () => Promise.resolve('token') }),
    });
    const short = createTimeBudget({ deadlineMs: 34_000, reserveMs: 30_000, now: () => 0 });
    await expect(tokens.getAccessToken({ budget: short })).rejects.toMatchObject({
      name: 'TimeBudgetExhaustedError',
    });
    expect(reads).toHaveLength(0);
    const enough = createTimeBudget({ deadlineMs: 45_000, reserveMs: 30_000, now: () => 0 });
    expect(await tokens.getAccessToken({ budget: enough })).toBe('token');
    expect(reads).toHaveLength(1);
  });

  it('las credenciales de Spotify se leen recién al primer token, y se reintenta si fallan', async () => {
    const reads: string[][] = [];
    let fail = true;
    const parameters = {
      getMany: (names: readonly string[]) => {
        reads.push([...names]);
        if (fail) return Promise.reject(new Error('SSM caído'));
        return Promise.resolve(new Map(names.map((n) => [n, `valor-${n.split('/').pop()}`])));
      },
      put: () => Promise.reject(new Error('no')),
    };
    const created: { clientId: string; clientSecret: string }[] = [];
    const tokens = lazySpotifyTokens({
      parameters,
      prefix: '/tracks365/',
      create: (options) => {
        created.push({ clientId: options.clientId, clientSecret: options.clientSecret });
        return { getAccessToken: () => Promise.resolve('token') };
      },
    });
    expect(reads).toEqual([]);
    await expect(tokens.getAccessToken()).rejects.toThrow('SSM caído');
    fail = false;
    expect(await tokens.getAccessToken()).toBe('token');
    expect(await tokens.getAccessToken()).toBe('token');
    expect(reads).toHaveLength(2);
    expect(created).toEqual([{ clientId: 'valor-client-id', clientSecret: 'valor-client-secret' }]);
  });
});

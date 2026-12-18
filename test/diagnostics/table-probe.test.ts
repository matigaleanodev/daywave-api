import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ROLE_NAMES, rolePolicies } from '../../infra/delivery.ts';
import {
  NOT_PROBED,
  PROBE_EVENT,
  PROBE_OPERATIONS,
  PROBE_PARTITIONS,
  PROBE_SORT_KEY,
  buildCommand,
  classify,
  isProbeEvent,
  runTableProbe,
  withTableProbe,
} from '../../src/diagnostics/table-probe.ts';

const error = (name: string, extra: object = {}) =>
  Object.assign(new Error('x'), { name, ...extra });
const denied = (message: string) =>
  Object.assign(new Error(message), { name: 'AccessDeniedException' });

describe('classify', () => {
  it('solo la condición fallida y la denegación dicen algo de la autorización', () => {
    expect(classify(error('ConditionalCheckFailedException')).verdict).toBe('authorized');
    expect(
      classify(
        error('TransactionCanceledException', {
          CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
        }),
      ).verdict,
    ).toBe('authorized');
    expect(classify(denied('x')).verdict).toBe('denied');
  });

  it('distingue de dónde viene la denegación', () => {
    const kind = (message: string) => classify(denied(message)).evidence;
    expect(kind('with an explicit deny in a resource-based policy')).toBe(
      'AccessDeniedException:resource-policy',
    );
    expect(kind('because no identity-based policy allows the dynamodb:PutItem action')).toBe(
      'AccessDeniedException:identity-implicit',
    );
    expect(kind('with an explicit deny in an identity-based policy')).toBe(
      'AccessDeniedException:identity-explicit',
    );
    expect(kind('otra cosa')).toBe('AccessDeniedException:unspecified');
  });

  it('una validación, un throttling o una cancelación distinta no prueban nada', () => {
    for (const name of [
      'ValidationException',
      'ThrottlingException',
      'ResourceNotFoundException',
      'Error',
    ]) {
      expect(classify(error(name)).verdict).toBe('inconclusive');
    }
    for (const code of ['ValidationError', 'TransactionConflict', 'None']) {
      expect(
        classify(error('TransactionCanceledException', { CancellationReasons: [{ Code: code }] }))
          .verdict,
      ).toBe('inconclusive');
    }
    expect(classify(error('TransactionCanceledException')).verdict).toBe('inconclusive');
  });

  it('un éxito es una escritura real y se informa como tal', () => {
    expect(classify(undefined).verdict).toBe('unexpected-success');
  });
});

describe('comandos de la sonda', () => {
  const commands = PROBE_PARTITIONS.flatMap((partition) =>
    PROBE_OPERATIONS.map((operation) => ({
      operation,
      partition,
      command: buildCommand(operation, 'tabla', partition),
    })),
  );

  it('toda escritura lleva una condición imposible y una clave reservada', () => {
    for (const { operation, partition, command } of commands) {
      const input = JSON.stringify(command.input);
      if (operation === 'PartiQL:UPDATE') {
        expect((command.input as { Statement: string }).Statement).toContain(
          '"daywave-never" = ? AND "daywave-never" <> ?',
        );
        expect(input).toContain(PROBE_SORT_KEY);
        continue;
      }
      expect(input).toContain('attribute_exists(#pk) AND attribute_not_exists(#pk)');
      expect(input).toContain(PROBE_SORT_KEY);
      expect(input).toContain(partition);
    }
  });

  it('nunca apunta al marcador editorial ni a una clave real', () => {
    const all = JSON.stringify(commands.map(({ command }) => command.input));
    expect(all).not.toContain('editorial-model');
    expect(
      all.match(/"date":\{"S":"([^"]*)"/g)?.every((text) => text.includes(PROBE_SORT_KEY)),
    ).toBe(true);
  });

  it('cada operación sondeada es de escritura y las no sondeadas se informan', () => {
    expect(new Set(commands.map(({ command }) => command.constructor.name))).toEqual(
      new Set([
        'PutItemCommand',
        'UpdateItemCommand',
        'DeleteItemCommand',
        'TransactWriteItemsCommand',
        'ExecuteStatementCommand',
      ]),
    );
    expect(NOT_PROBED.map(({ operation }) => operation)).toContain('BatchWriteItem');
  });

  it('cubre toda partición que algún rol o la resource policy puede escribir', () => {
    const wanted = new Set<string>();
    for (const role of ROLE_NAMES) {
      for (const statement of rolePolicies()[role] as {
        Condition?: Record<string, Record<string, unknown>>;
      }[]) {
        for (const [name, operator] of Object.entries(statement.Condition ?? {})) {
          if (name.endsWith('Null')) continue;
          for (const value of ([] as unknown[]).concat(operator['dynamodb:LeadingKeys'] ?? [])) {
            if (typeof value === 'string') wanted.add(value);
          }
        }
      }
    }
    expect(wanted.size).toBeGreaterThan(20);
    const covered = (key: string) =>
      PROBE_PARTITIONS.some((partition) =>
        key.endsWith('*') ? partition.startsWith(key.slice(0, -1)) : partition === key,
      );
    expect([...wanted].filter((key) => !covered(key))).toEqual([]);
  });
});

describe('runTableProbe', () => {
  it('recorre todas las particiones y operaciones y resume los veredictos', async () => {
    const sent: unknown[] = [];
    const client = {
      async send(command: { input: { Key?: { pk: { S: string } } } }) {
        sent.push(command);
        const text = JSON.stringify(command.input);
        if (text.includes('"ENTRY"')) throw error('ConditionalCheckFailedException');
        if (text.includes('"DIST"')) throw error('ValidationException');
        throw denied('with an explicit deny in a resource-based policy');
      },
    };
    const report = await runTableProbe(client as never, {
      table: 'tabla',
      identity: 'prueba',
    });
    const total = PROBE_PARTITIONS.length * PROBE_OPERATIONS.length;
    expect(sent).toHaveLength(total);
    expect(report.results).toHaveLength(total);
    expect(report.summary).toEqual({
      authorized: PROBE_OPERATIONS.length,
      inconclusive: PROBE_OPERATIONS.length,
      denied: total - 2 * PROBE_OPERATIONS.length,
      'unexpected-success': 0,
    });
  });

  it('marca una escritura exitosa', async () => {
    const report = await runTableProbe({ send: async () => ({}) } as never, {
      table: 't',
      identity: 'i',
    });
    expect(report.summary['unexpected-success']).toBe(report.results.length);
  });
});

describe('envoltorio de las Lambdas', () => {
  const client = () =>
    ({ send: async () => Promise.reject(denied('no identity-based policy allows')) }) as never;

  it('solo el evento exacto activa la sonda', () => {
    expect(isProbeEvent({ daywaveProbe: PROBE_EVENT })).toBe(true);
    for (const event of [
      undefined,
      null,
      {},
      { daywaveProbe: true },
      { scheduledTime: 'x' },
      { requestContext: {} },
      'texto',
    ]) {
      expect(isProbeEvent(event)).toBe(false);
    }
  });

  it('deja pasar los demás eventos al handler original', async () => {
    const wrapped = withTableProbe(
      async (event: { n: number }, context: string) => `${event.n}${context}`,
      { TRACKS_TABLE_NAME: 't' },
      client,
    );
    expect(await wrapped({ n: 1 }, 'c')).toBe('1c');
  });

  it('responde la matriz de su rol sin llamar al handler', async () => {
    let called = false;
    const wrapped = withTableProbe(
      (_event: unknown) => {
        called = true;
      },
      { TRACKS_TABLE_NAME: 't', AWS_LAMBDA_FUNCTION_NAME: 'tracks365-xpost' },
      client,
    );
    const report = (await wrapped({ daywaveProbe: PROBE_EVENT })) as unknown as {
      identity: string;
      summary: { denied: number };
    };
    expect(called).toBe(false);
    expect(report.identity).toBe('tracks365-xpost');
    expect(report.summary.denied).toBe(PROBE_PARTITIONS.length * PROBE_OPERATIONS.length);
  });

  it('un evento de sonda mal escrito falla en vez de ejecutar el job real', () => {
    let called = false;
    const wrapped = withTableProbe(
      (_event: unknown) => (called = true),
      { TRACKS_TABLE_NAME: 't' },
      client,
    );
    expect(() => wrapped({ daywaveProbe: 'table-write-isolaton' } as never)).toThrow('no válido');
    expect(() => wrapped({ daywaveProbe: true } as never)).toThrow('no válido');
    expect(called).toBe(false);
  });

  it('exige el nombre de la tabla', () => {
    const wrapped = withTableProbe((_event: unknown) => 1, {}, client);
    expect(() => wrapped({ daywaveProbe: PROBE_EVENT })).toThrow('TRACKS_TABLE_NAME');
  });

  it('las seis Lambdas con escritura exportan el handler envuelto', () => {
    for (const file of [
      'admin-handler',
      'editorial-handler',
      'generate-daily-track-handler',
      'social-handler',
      'sync-playlist-handler',
      'x-post-handler',
    ]) {
      const source = readFileSync(new URL(`../../src/jobs/${file}.ts`, import.meta.url), 'utf8');
      expect(source, file).toMatch(/export const handler = withTableProbe\(/);
    }
  });
});

describe('runTableProbe: secuencial y con reintentos acotados', () => {
  const conflict = () =>
    error('TransactionCanceledException', {
      CancellationReasons: [{ Code: 'TransactionConflict' }],
    });
  const run = (send: (command: unknown, call: number) => Promise<unknown>) => {
    const sleeps: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    const client = {
      async send(command: unknown) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        calls += 1;
        try {
          await new Promise((resolve) => setImmediate(resolve));
          return await send(command, calls);
        } finally {
          inFlight -= 1;
        }
      },
    };
    return runTableProbe(client as never, {
      table: 't',
      identity: 'i',
      sleep: async (ms) => void sleeps.push(ms),
    }).then((report) => ({ report, sleeps, maxInFlight, calls: () => calls }));
  };

  it('nunca tiene dos llamadas en vuelo', async () => {
    const { maxInFlight } = await run(async () => {
      throw error('ConditionalCheckFailedException');
    });
    expect(maxInFlight).toBe(1);
  });

  it('reintenta un conflicto transitorio, se recupera y conserva cada intento', async () => {
    const { report, sleeps } = await run(async (_command, call) => {
      if (call <= 2) throw conflict();
      throw error('ConditionalCheckFailedException');
    });
    expect(report.results[0]).toMatchObject({
      verdict: 'authorized',
      attempts: [
        'TransactionCanceled:TransactionConflict',
        'TransactionCanceled:TransactionConflict',
        'ConditionalCheckFailedException',
      ],
    });
    expect(sleeps).toEqual([200, 800]);
    expect(report.results[1]?.attempts).toBeUndefined();
    expect(report.summary.inconclusive).toBe(0);
  });

  it('un conflicto persistente sigue siendo inconclusive tras un número acotado de intentos', async () => {
    const { report, calls } = await run(async (_command, call) => {
      if (call <= 4) throw conflict();
      throw error('ConditionalCheckFailedException');
    });
    expect(report.results[0]).toMatchObject({ verdict: 'inconclusive' });
    expect(report.results[0]?.attempts).toHaveLength(4);
    expect(calls()).toBe(report.results.length + 3);
  });

  it('no reintenta denegaciones, otros errores ni éxitos inesperados', async () => {
    for (const failure of [
      denied('with an explicit deny in a resource-based policy'),
      error('ValidationException'),
      undefined,
    ]) {
      const { report, calls } = await run(async () => {
        if (failure) throw failure;
        return {};
      });
      expect(calls()).toBe(report.results.length);
      expect(report.results.every((result) => result.attempts === undefined)).toBe(true);
    }
  });

  it('un cancelamiento mezclado no es un conflicto transitorio', async () => {
    const { report, calls } = await run(async () => {
      throw error('TransactionCanceledException', {
        CancellationReasons: [{ Code: 'TransactionConflict' }, { Code: 'ConditionalCheckFailed' }],
      });
    });
    expect(calls()).toBe(report.results.length);
    expect(report.summary.inconclusive).toBe(report.results.length);
  });
});

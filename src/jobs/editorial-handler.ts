import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { withTableProbe } from '../diagnostics/table-probe.ts';
/**
 * Lambda del tick editorial horario (EventBridge Scheduler, DISABLED hasta que Mati lo active).
 * Aunque el Scheduler esté activo, el tick no escribe nada sin el modelo editorial y sin
 * `editorial tick enable`. La alarma técnica cubre errores sin un aviso editorial registrado.
 */
import { runEditorialTick, type TickDependencies } from '../editorial/tick.ts';
import { createEditorialTickDependencies } from './editorial-dependencies.ts';

type Log = NonNullable<TickDependencies['log']>;

/** Eventos que van a stderr para filtrarlos rápido en CloudWatch. */
const ERROR_EVENTS = new Set(['step.failed', 'alert.error', 'lock.lost', 'tick.error']);

export const jsonLog: Log = (record) =>
  (ERROR_EVENTS.has(record.event) ? console.error : console.log)(
    JSON.stringify({ source: 'editorial-tick', ...record }),
  );

export interface LambdaContextLike {
  getRemainingTimeInMillis(): number;
}

export function createEditorialHandler(
  dependencies: (context: LambdaContextLike, log: Log) => TickDependencies,
  log: Log = jsonLog,
) {
  return async (event: { scheduledTime?: string } | undefined, context: LambdaContextLike) => {
    const scheduled = typeof event?.scheduledTime === 'string' ? event.scheduledTime : 'manual';
    // El error original no viaja (ni como cause): su mensaje podría llevar un título.
    let failure = 'Error';
    const report = await Promise.resolve()
      .then(() => runEditorialTick(dependencies(context, log)))
      .catch((error: unknown) => {
        failure =
          (error instanceof Error ? error.name.replace(/[^A-Za-z0-9_.-]/g, '') : '') || 'Error';
        return null;
      });
    if (!report) {
      log({ event: 'tick.error', tickId: 'none', scheduledTime: scheduled, error: failure });
      throw new Error('Editorial tick failed');
    }
    if (report.technicalFailure) throw new Error('Editorial tick failed');
    return {
      status: report.status,
      tickId: report.tickId,
      steps: report.steps.map((s) => ({ name: s.name, status: s.status })),
    };
  };
}

export const handler = withTableProbe(
  createEditorialHandler((context, log) =>
    createEditorialTickDependencies(
      process.env,
      { remainingMs: () => context.getRemainingTimeInMillis() },
      log,
    ),
  ),
  process.env,
  () => new DynamoDBClient({}),
);

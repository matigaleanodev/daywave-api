import type { TickContext, TickStepResult } from '../../editorial/tick.ts';
import { TimeBudgetExhaustedError, type TimeBudget } from '../../shared/time-budget.ts';
import { collectEphemerides, type CollectorDeps } from './collector.ts';
import type { CollectorSources } from './probe.ts';

/** Pedidos externos por tick: con la cola por host son unos dos minutos en el peor caso. */
export const MAX_REQUESTS_PER_TICK = 60;
/**
 * Margen que las fuentes dejan libre, además de la reserva del tick, para ingresar el último lote
 * y guardar el avance. La reserva queda entera para los avisos, el resultado y el candado.
 */
export const SOURCES_MARGIN_MS = 10_000;

const fits = (budget: TimeBudget, ms: number) => {
  try {
    budget.ensure(ms, 'ephemeris collection sources');
    return true;
  } catch (error) {
    if (error instanceof TimeBudgetExhaustedError) return false;
    throw error;
  }
};

/**
 * Milisegundos utilizables sin tocar la reserva. `remainingMs()` no la descuenta y la interfaz no
 * la expone, así que se busca el mayor tiempo que `ensure` acepta.
 */
export function usableMs(budget: TimeBudget): number {
  let low = 0;
  let high = Math.max(0, Math.floor(budget.remainingMs()));
  if (!fits(budget, 0)) return 0;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(budget, mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

export interface CollectStepDeps extends Omit<CollectorDeps, 'sources'> {
  /** Fuentes que dejan de pedir en `deadlineMs` (ver `createCollectorSources`). */
  sourcesUntil(deadlineMs: number): CollectorSources;
  maxRequests?: number;
  clock?: () => number;
}

/**
 * Paso `collect` del tick editorial (lo registra el hilo 3 en `TICK_STEPS`): una porción acotada
 * de la recopilación del mes. El log lleva solo contadores.
 */
export function createCollectStep({
  sourcesUntil,
  maxRequests = MAX_REQUESTS_PER_TICK,
  clock = Date.now,
  ...deps
}: CollectStepDeps) {
  return async (context: TickContext): Promise<TickStepResult> => {
    const deadline = clock() + usableMs(context.budget) - SOURCES_MARGIN_MS;
    const result = await collectEphemerides(
      { ...deps, sources: sourcesUntil(deadline) },
      { now: context.now, budget: context.budget, maxRequests },
    );
    context.log('ephemeris-collect', {
      status: result.status,
      more: result.more,
      ...(result.reason && { reason: result.reason }),
      ...result.counts,
    });
    return { status: result.status, counts: result.counts, more: result.more };
  };
}

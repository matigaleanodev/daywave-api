import type { TickContext, TickStepResult } from '../../editorial/tick.ts';
import { collectEphemerides, type CollectorDeps } from './collector.ts';
import type { CollectorSources } from './probe.ts';

/** Pedidos externos por tick: con la cola por host son unos dos minutos en el peor caso. */
export const MAX_REQUESTS_PER_TICK = 60;
/** Margen que las fuentes dejan libre al final para guardar el avance y el resto del tick. */
export const SOURCES_MARGIN_MS = 10_000;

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
    const deadline = clock() + context.budget.remainingMs() - SOURCES_MARGIN_MS;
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

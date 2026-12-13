/**
 * Pasos del tick editorial para disponibilidad (`availability`) y banco (`bank`).
 *
 * Los tipos del tick y de los avisos son estructurales (iguales a los de tick.ts y alerts.ts):
 * así este archivo no depende del orden en que se integren los hilos.
 */
import type { CatalogRepository } from '../catalog/repository.ts';
import type { AvailabilityProbe } from '../spotify/availability-probe.ts';
import { createAvailabilityService } from './availability.ts';
import { createBankService } from './bank.ts';
import type { EditorialStore } from './store.ts';

type Fields = Record<string, string | number | boolean>;

interface StepAlertInput {
  kind: 'link-unavailable' | 'bank-short';
  key: string;
  level: 'operational' | 'decision' | 'critical';
  summary: string;
  date?: string;
  detail?: Fields;
}

export interface StepContext {
  now: Date;
  tickId: string;
  alerts: { sync(kind: StepAlertInput['kind'], inputs: StepAlertInput[]): Promise<unknown> };
  log(event: string, fields?: Fields): void;
}

export interface StepResult {
  status: 'ok' | 'partial' | 'skipped';
  counts?: Record<string, number>;
  more?: boolean;
}

export interface EditorialStep {
  name: 'availability' | 'bank';
  requires?: string[];
  run(ctx: StepContext): Promise<StepResult>;
}

/**
 * Comprueba los enlaces de las fechas próximas (72 h y 24 h antes de que se vean) con el
 * presupuesto de pedidos del tick. Un 429 deja el bloqueo compartido y corta la tanda.
 */
export function createAvailabilityStep({
  store,
  probe,
  maxRequests,
}: {
  store: EditorialStore;
  probe: AvailabilityProbe;
  maxRequests?: number;
}): EditorialStep {
  return {
    name: 'availability',
    async run(ctx) {
      const service = createAvailabilityService({
        store,
        probe,
        now: () => ctx.now,
        ...(maxRequests !== undefined && { maxRequests }),
      });
      const run = await service.run();
      await ctx.alerts.sync(
        'link-unavailable',
        run.incidents.map((i) => ({
          kind: 'link-unavailable' as const,
          key: i.key,
          level: i.level,
          date: i.date,
          summary:
            i.status === 'unavailable'
              ? `Enlace de Spotify no disponible para ${i.date} (dos comprobaciones)`
              : `Enlace de Spotify sin confirmar para ${i.date}`,
          detail: {
            entryId: i.entryId,
            recordingId: i.recordingId,
            status: i.status,
            attempts: i.attempts,
          },
        })),
      );
      const counts = {
        checked: run.checked.length,
        requests: run.requests,
        pending: run.pending.length,
        unavailable: run.incidents.filter((i) => i.status === 'unavailable').length,
      };
      if (run.blockedUntil) ctx.log('spotify-blocked', { until: run.blockedUntil });
      const more = run.pending.length > 0;
      return { status: more ? 'partial' : 'ok', counts, more };
    },
  };
}

/** Repone el banco después de la contingencia (que pudo haber usado una reserva). */
export function createBankStep({
  store,
  catalog,
}: {
  store: EditorialStore;
  catalog: CatalogRepository;
}): EditorialStep {
  return {
    name: 'bank',
    requires: ['contingency'],
    async run(ctx) {
      const bank = createBankService({ store, catalog, now: () => ctx.now });
      const { data } = await bank.refresh({
        requestId: `${ctx.tickId}-bank`,
        actor: 'system',
        reason: 'reposición del tick',
      });
      await ctx.alerts.sync(
        'bank-short',
        bank.incidentsOf(data).map((i) => ({
          kind: 'bank-short' as const,
          key: i.key,
          level: i.level,
          summary: `Banco de reservas con ${i.size - i.missing} de ${i.size}: faltan aprobadas elegibles`,
          detail: { missing: i.missing, size: i.size },
        })),
      );
      return {
        status: 'ok',
        counts: { removed: data.removed.length, added: data.added.length, missing: data.missing },
      };
    },
  };
}

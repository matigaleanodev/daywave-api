/** Pasos del tick editorial para disponibilidad (`availability`) y banco (`bank`). */
import type { CatalogRepository } from '../catalog/repository.ts';
import type { AvailabilityProbe } from '../spotify/availability-probe.ts';
import type { AlertInput } from './alerts.ts';
import { createAvailabilityService } from './availability.ts';
import { createBankService } from './bank.ts';
import type { EditorialStore } from './store.ts';
import { hasTimeFor, type EditorialTickStep } from './tick.ts';

/** Margen para no empezar un pedido a Spotify que no alcanzaría a terminar (timeout de la sonda). */
const PROBE_MARGIN_MS = 20_000;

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
}): EditorialTickStep {
  return {
    name: 'availability',
    async run(ctx) {
      const service = createAvailabilityService({
        store,
        probe,
        now: () => ctx.now,
        ...(maxRequests !== undefined && { maxRequests }),
      });
      const run = await service.run({
        hasTime: () => hasTimeFor(ctx.budget, PROBE_MARGIN_MS, 'availability probe'),
      });
      await ctx.alerts.sync(
        'link-unavailable',
        run.incidents.map((i): AlertInput => ({
          kind: 'link-unavailable',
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
}): EditorialTickStep {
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

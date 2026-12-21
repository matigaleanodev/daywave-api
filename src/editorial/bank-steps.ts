/** Pasos del tick editorial para disponibilidad (`availability`) y banco (`bank`). */
import type { CatalogRepository } from '../catalog/repository.ts';
import type { PlaybackResolver } from '../links/playback.ts';
import type { AlertInput } from './alerts.ts';
import { createAvailabilityService, type AvailabilityIncident } from './availability.ts';
import { createBankService } from './bank.ts';
import type { EditorialStore } from './store.ts';
import type { EditorialTickStep } from './tick.ts';

const summaryOf = (i: AvailabilityIncident) => {
  if (i.kind === 'link-check-failed') {
    return i.reason === 'auth'
      ? 'Spotify rechazó las credenciales del control de disponibilidad'
      : `Spotify no respondió en ${i.attempts} controles de disponibilidad seguidos`;
  }
  if (i.kind === 'link-ambiguous') {
    return `Reproducción ambigua para ${i.date}: la identificación no es concluyente; decide Mati`;
  }
  return i.status === 'unavailable'
    ? `Reproducción no disponible para ${i.date} (dos comprobaciones)`
    : `Reproducción sin confirmar para ${i.date}`;
};

const alertOf = (i: AvailabilityIncident): AlertInput => ({
  kind: i.kind,
  key: i.key,
  level: i.level,
  ...(i.date && { date: i.date }),
  summary: summaryOf(i),
  detail: {
    ...(i.entryId && { entryId: i.entryId }),
    ...(i.recordingId && { recordingId: i.recordingId }),
    ...(i.status && { status: i.status }),
    ...(i.reason && { reason: i.reason }),
    ...(i.dates !== undefined && { dates: i.dates }),
    attempts: i.attempts,
  },
});

/**
 * Comprueba la reproducción de las fechas próximas (72 h y 24 h antes de que se vean), resuelta
 * bajo demanda, con el tope de solicitudes del tick. Un 429 deja el bloqueo compartido y corta la
 * tanda. Avisa la indisponibilidad confirmada, la identificación ambigua y las fallas técnicas
 * que se repiten o rechazan las credenciales.
 */
export function createAvailabilityStep({
  store,
  catalog,
  resolver,
  maxRequests,
  now,
}: {
  store: EditorialStore;
  catalog: Pick<CatalogRepository, 'getWork' | 'getArtist'>;
  resolver: PlaybackResolver;
  maxRequests?: number;
  now?: () => Date;
}): EditorialTickStep {
  return {
    name: 'availability',
    async run(ctx) {
      const service = createAvailabilityService({
        store,
        catalog,
        resolver,
        now: now ?? (() => ctx.now),
        ...(maxRequests !== undefined && { maxRequests }),
      });
      const run = await service.run({ budget: ctx.budget });
      for (const kind of ['link-unavailable', 'link-ambiguous', 'link-check-failed'] as const) {
        await ctx.alerts.sync(kind, run.incidents.filter((i) => i.kind === kind).map(alertOf));
      }
      const counts = {
        checked: run.checked.length,
        requests: run.requests,
        pending: run.pending.length,
        unavailable: run.incidents.filter((i) => i.status === 'unavailable').length,
        ambiguous: run.incidents.filter((i) => i.kind === 'link-ambiguous').length,
        failures: run.checked.filter((c) =>
          ['timeout', 'rate-limited', 'auth', 'outage'].includes(c.result),
        ).length,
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

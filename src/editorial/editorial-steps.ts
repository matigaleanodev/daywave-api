/**
 * Pasos del tick editorial: cierre semanal, revalidación de la ventana y contingencia.
 * Cada paso es idempotente: repetirlo no duplica cambios ni avisos. Ninguno activa el modelo
 * editorial ni escribe si falta su marca. Los avisos llevan fechas, ids y códigos; nunca
 * títulos ni artistas.
 *
 * Los tipos del tick y de los avisos son estructurales y coinciden con los de tick.ts y
 * alerts.ts, así este módulo no depende del orden en que se integren.
 */
import type { IsoDate } from '../shared/dates.ts';
import { addDays } from '../shared/dates.ts';
import { EDITORIAL_MARKER } from '../tracks/legacy-guard.ts';
import type { Contingency, ContingencyOutcome } from './contingency.ts';
import { firstOpenDate } from './contingency.ts';
import type { DateAssessment, EditorialService } from './service.ts';
import type { EditorialStore } from './store.ts';
import {
  closeRecordKey,
  lastScheduledClose,
  protectionStatus,
  recordClose,
} from './weekly-close.ts';

type AlertLevel = 'operational' | 'decision' | 'critical';
type Detail = Record<string, string | number | boolean>;

export interface StepAlert {
  kind: string;
  key: string;
  level: AlertLevel;
  summary: string;
  date?: IsoDate;
  detail?: Detail;
}

export interface StepAlerts {
  raise(input: StepAlert): Promise<unknown>;
  resolve(key: string, reason: string): Promise<unknown>;
  sync(kind: string, inputs: StepAlert[]): Promise<unknown>;
}

export interface StepContext {
  now: Date;
  tickId: string;
  alerts: StepAlerts;
  log(event: string, fields?: Detail): void;
}

export interface StepResult {
  status: 'ok' | 'partial' | 'skipped';
  counts?: Record<string, number>;
  more?: boolean;
}

export interface EditorialStep {
  name: 'close' | 'revalidate' | 'contingency';
  requires?: string[];
  run(ctx: StepContext): Promise<StepResult>;
}

/** Días hacia adelante que revalida cada tick. */
export const WINDOW_DAYS = 30;
/** Revisiones e incompletas se avisan si llegan en este plazo (o si ya están protegidas). */
const REVIEW_NOTICE_DAYS = 14;
/** Una fecha sin edición publicable es crítica si se vuelve visible en este plazo. */
const CRITICAL_HOURS = 48;

interface Deps {
  store: EditorialStore;
  publicationStart?: IsoDate;
}

const modelActive = async (store: EditorialStore) =>
  (await store.get(EDITORIAL_MARKER.pk, EDITORIAL_MARKER.date)) !== null;

/** Horas hasta que la fecha empieza a verse en algún huso (UTC+14). */
const hoursUntilVisible = (date: IsoDate, now: Date) =>
  (Date.parse(`${date}T00:00:00Z`) - 14 * 3_600_000 - now.getTime()) / 3_600_000;

const tally = (outcomes: ContingencyOutcome[]) => {
  const counts: Record<string, number> = {};
  for (const o of outcomes) counts[o.action] = (counts[o.action] ?? 0) + 1;
  return counts;
};

/** Avisos de una contingencia aplicada: el cambio y su efecto en la publicación de X. */
async function announce(alerts: StepAlerts, outcomes: ContingencyOutcome[]) {
  for (const o of outcomes) {
    if (o.action !== 'replaced' || !o.to) continue;
    const detail: Detail = {
      step: o.step ?? 0,
      to: o.to,
      ...(o.from && { from: o.from }),
      causes: (o.causes ?? []).join(',') || 'sin-edicion',
    };
    await alerts.raise({
      kind: 'contingency-applied',
      key: `contingency-applied#${o.date}#${o.to}`,
      level: 'operational',
      summary: `${o.date}: contingencia paso ${o.step ?? '?'} (${o.from ?? 'hueco'} → ${o.to})`,
      date: o.date,
      detail,
    });
    await alerts.raise({
      kind: 'x-post-changed',
      key: `x-post-changed#${o.date}#${o.to}`,
      level: 'operational',
      summary: `${o.date}: cambió la edición; revisar el texto de X de ${o.to}`,
      date: o.date,
      detail,
    });
    await alerts.resolve(`schedule-gap#${o.date}`, 'contingencia');
  }
}

/** Cierre semanal: una sola vez por semana, después de completar lo que se pueda. */
export function createCloseStep({
  store,
  contingency,
  publicationStart = '2027-01-01',
}: Deps & { contingency: Contingency }): EditorialStep {
  return {
    name: 'close',
    async run(ctx) {
      if (!(await modelActive(store))) return { status: 'skipped' };
      const { config } = await protectionStatus({ store, now: ctx.now });
      const close = lastScheduledClose(ctx.now, config);
      if (close.week.to < publicationStart) return { status: 'skipped' };
      const key = `close-failed#${close.week.from}`;
      if (await store.get('JOB', closeRecordKey(close.week))) {
        await ctx.alerts.resolve(key, 'cerrada');
        return { status: 'ok', counts: { closed: 0 } };
      }
      try {
        const outcomes = await contingency.resolveFirm();
        await announce(ctx.alerts, outcomes);
        const counts = tally(outcomes);
        // Un conflicto se reintenta en el próximo tick: la semana todavía no queda cerrada.
        if (outcomes.some((o) => o.reason === 'conflicto')) {
          ctx.log('editorial.close.retry', { week: close.week.from, ...counts });
          return { status: 'partial', counts, more: true };
        }
        const summary = {
          ...counts,
          unresolved: outcomes.filter((o) => o.action === 'none').map((o) => o.date),
        };
        const recorded = await recordClose(store, close, summary, ctx.now);
        await ctx.alerts.resolve(key, 'cerrada');
        ctx.log('editorial.close', { week: close.week.from, recorded, ...counts });
        return { status: 'ok', counts: { ...counts, closed: recorded === 'recorded' ? 1 : 0 } };
      } catch (error) {
        await ctx.alerts.raise({
          kind: 'close-failed',
          key,
          level: 'critical',
          summary: `El cierre de la semana del ${close.week.from} no terminó; se reintenta`,
          detail: { week: close.week.from, error: error instanceof Error ? error.name : 'error' },
        });
        throw error;
      }
    },
  };
}

/** Revalida la ventana y deja abiertos solo los avisos que siguen vigentes. */
export function createRevalidateStep({
  store,
  service,
  publicationStart = '2027-01-01',
  windowDays = WINDOW_DAYS,
}: Deps & { service: EditorialService; windowDays?: number }): EditorialStep {
  return {
    name: 'revalidate',
    async run(ctx) {
      if (!(await modelActive(store))) return { status: 'skipped' };
      const { protectedThrough } = await protectionStatus({ store, now: ctx.now });
      const from = firstOpenDate(ctx.now, publicationStart);
      const to = addDays(from, windowDays - 1);
      const { dates } = await service.assessWindow({ from, to, protectedThrough });
      const soon = addDays(from, REVIEW_NOTICE_DAYS - 1);
      const gaps: StepAlert[] = [];
      const pinned: StepAlert[] = [];
      const review: StepAlert[] = [];
      for (const d of dates) {
        if (d.status === 'gap') gaps.push(gapAlert(d));
        else if (d.status === 'compromised' && d.pinned) pinned.push(pinnedAlert(d));
        else if (d.status === 'compromised' && !d.protected) review.push(reviewAlert(d));
        else if (
          (d.status === 'review' || d.status === 'incomplete') &&
          (d.protected || d.date <= soon)
        ) {
          review.push(reviewAlert(d));
        }
      }
      await ctx.alerts.sync('schedule-gap', gaps);
      await ctx.alerts.sync('pinned-compromised', pinned);
      await ctx.alerts.sync('review-due', review);
      const counts: Record<string, number> = { dates: dates.length };
      for (const d of dates) counts[d.status] = (counts[d.status] ?? 0) + 1;
      ctx.log('editorial.revalidate', { from, to, ...counts });
      return { status: 'ok', counts };
    },
  };
}

/** Aplica la contingencia en las fechas firmes y avisa lo que no tiene solución automática. */
export function createContingencyStep({
  store,
  contingency,
}: Deps & { contingency: Contingency }): EditorialStep {
  return {
    name: 'contingency',
    requires: ['revalidate'],
    async run(ctx) {
      if (!(await modelActive(store))) return { status: 'skipped' };
      const outcomes = await contingency.resolveFirm();
      await announce(ctx.alerts, outcomes);
      const nothing: StepAlert[] = outcomes
        .filter((o) => o.action === 'none' && o.step === 4)
        .map((o) => ({
          kind: 'nothing-publishable',
          key: `nothing-publishable#${o.date}`,
          level: hoursUntilVisible(o.date, ctx.now) <= CRITICAL_HOURS ? 'critical' : 'decision',
          summary: `${o.date}: no hay edición publicable ni alternativa válida; decide Mati`,
          date: o.date,
          detail: { causes: (o.causes ?? []).join(',') || 'sin-edicion' },
        }));
      await ctx.alerts.sync('nothing-publishable', nothing);
      const counts = tally(outcomes);
      const conflicts = outcomes.some((o) => o.reason === 'conflicto');
      ctx.log('editorial.contingency', counts);
      return conflicts ? { status: 'partial', counts, more: true } : { status: 'ok', counts };
    },
  };
}

const codes = (d: DateAssessment) => [...d.blocking, ...d.review, ...d.pending].join(',');

const gapAlert = (d: DateAssessment): StepAlert => ({
  kind: 'schedule-gap',
  key: `schedule-gap#${d.date}`,
  level: d.protected ? 'critical' : 'decision',
  summary: `${d.date} no tiene edición${d.protected ? ' y ya está protegida' : ''}`,
  date: d.date,
});

const pinnedAlert = (d: DateAssessment): StepAlert => ({
  kind: 'pinned-compromised',
  key: `pinned-compromised#${d.date}`,
  level: 'critical',
  summary: `${d.date} está fijada y comprometida: no se reemplaza; decide Mati`,
  date: d.date,
  detail: { entryId: d.entryId ?? '', codes: codes(d) },
});

const reviewAlert = (d: DateAssessment): StepAlert => ({
  kind: 'review-due',
  key: `review-due#${d.date}`,
  level: 'decision',
  summary: `${d.date} necesita revisión (${d.status})`,
  date: d.date,
  detail: { entryId: d.entryId ?? '', status: d.status, codes: codes(d) },
});

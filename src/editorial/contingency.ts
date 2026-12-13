/**
 * Contingencia editorial: qué se publica en una fecha cuya edición ya no sirve.
 *
 * Orden fijo y determinista, sin IA: 1) la edición programada, si sigue siendo válida;
 * 2) el banco de reserva, en su orden, revalidando cada candidata; 3) una entrada aprobada
 * del catálogo que siga siendo elegible; 4) no publicar y avisar. Nunca aprueba pendientes,
 * nunca toca fijadas ni fechas visibles y nunca publica una edición incompleta. Es distinta
 * de la contingencia operativa v1.2.0, que no cambia.
 */
import { createHash } from 'node:crypto';
import type { CatalogRepository } from '../catalog/repository.ts';
import { isConfirmedUnavailable, type LinkWithAvailability } from './availability.ts';
import type { IsoDate } from '../shared/dates.ts';
import { addDays } from '../shared/dates.ts';
import { EDITORIAL_MARKER } from '../tracks/legacy-guard.ts';
import type { DateAssessment, EditorialService } from './service.ts';
import { EditorialError } from './service.ts';
import type { EditorialStore } from './store.ts';
import type { Entry } from './types.ts';
import { dateProtection, protectionStatus } from './weekly-close.ts';

export const BANK_KEY = { pk: 'BANK', date: 'current' } as const;
/** Cuántas candidatas del catálogo se prueban como máximo por fecha. */
const MAX_CATALOG_TRIES = 20;

export type ContingencyStep = 1 | 2 | 3 | 4;

export interface ContingencyOutcome {
  date: IsoDate;
  /**
   * `kept`: la edición sigue (paso 1). `replaced`: se usó el paso 2 o 3. `none`: no hay
   * alternativa o la fecha no admite cambios automáticos. `skipped`: no corresponde actuar.
   */
  action: 'kept' | 'replaced' | 'none' | 'skipped';
  step?: ContingencyStep;
  reason: string;
  assessment?: DateAssessment;
  from?: string;
  to?: string;
  /** Códigos que comprometieron la edición anterior. */
  causes?: string[];
  requestId?: string;
}

export interface ContingencyOptions {
  dryRun?: boolean;
  /** Fuera de la semana protegida solo se informa: lo flexible se resuelve al cerrar. */
  allowFlexible?: boolean;
}

export function createContingency({
  store,
  service,
  catalog,
  now,
  publicationStart = '2027-01-01',
}: {
  store: EditorialStore;
  service: EditorialService;
  catalog: Pick<CatalogRepository, 'getWork'>;
  now: () => Date;
  publicationStart?: IsoDate;
}) {
  const modelActive = async () =>
    (await store.get(EDITORIAL_MARKER.pk, EDITORIAL_MARKER.date)) !== null;

  async function bankIds(): Promise<string[]> {
    const bank = await store.get(BANK_KEY.pk, BANK_KEY.date);
    const ids = (bank?.data as { entryIds?: unknown } | undefined)?.entryIds;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  }

  /** Requisitos baratos antes de pedirle al servicio la evaluación completa. */
  async function usable(entry: Entry | undefined, date: IsoDate) {
    if (!entry || entry.state !== 'approved' || entry.date) return false;
    if (!entry.selection || !entry.notesApproval) return false;
    if (entry.dateBound && entry.dateBound !== date) return false;
    const link = await store.get('LINK', `spotify#${entry.recordingId}`);
    if (!link) return false;
    return !isConfirmedUnavailable(link.data as LinkWithAvailability);
  }

  async function entryOf(id: string) {
    return (await store.get('ENTRY', id))?.data as Entry | undefined;
  }

  /** Candidatas del catálogo: más separación del artista, aprobada hace más, id. */
  async function catalogCandidates(date: IsoDate, excluded: Set<string>) {
    const entries: Entry[] = [];
    for (const item of await store.list('ENTRY')) {
      const entry = item.data as Entry;
      if (excluded.has(entry.id) || !(await usable(entry, date))) continue;
      entries.push(entry);
    }
    const distance = new Map<string, number>();
    const artistOf = new Map<string, string>();
    for (const item of await store.list('ARTIST')) {
      const dates = (item.data as { dates?: IsoDate[] }).dates ?? [];
      const gap = Math.min(...dates.map((d) => Math.abs(daysBetween(d, date))));
      distance.set(item.date.replace(/^art#/, ''), gap);
    }
    for (const entry of entries) {
      const work = await catalog.getWork(entry.workId);
      const recording = work?.recordings.find((r) => r.id === entry.recordingId);
      if (recording) artistOf.set(entry.id, recording.artistId);
    }
    const gapOf = (entry: Entry) => {
      const artist = artistOf.get(entry.id);
      const gap = artist === undefined ? undefined : distance.get(artist);
      return gap ?? Number.POSITIVE_INFINITY;
    };
    return entries
      .sort(
        (a, b) =>
          gapOf(b) - gapOf(a) ||
          (a.selection?.at ?? '').localeCompare(b.selection?.at ?? '') ||
          a.id.localeCompare(b.id),
      )
      .slice(0, MAX_CATALOG_TRIES);
  }

  async function tryAssign(
    date: IsoDate,
    candidate: string,
    current: string | undefined,
    step: 2 | 3,
    causes: string[],
    dryRun: boolean,
    dayVersion: number,
  ): Promise<'ok' | 'rejected' | 'conflict'> {
    const options = {
      replace: current !== undefined,
      expectedEntryId: current ?? null,
      expectedVersion: dayVersion,
      contingency: { step, causes },
      ...(step === 2 && { fromBank: true }),
    };
    const reason = `contingencia: paso ${step}; causa ${causes.join(', ') || 'sin-edicion'}`;
    try {
      await service.assign(date, candidate, options, { actor: 'system', dryRun: true, reason });
      if (dryRun) return 'ok';
      const outcome = await service.assign(date, candidate, options, {
        actor: 'system',
        reason,
        requestId: requestIdOf(date, current, candidate, causes, dayVersion),
      });
      // Una orden repetida devuelve lo guardado: solo vale si la fecha sigue con la candidata.
      if (outcome.replayed) {
        const day = (await store.get('DAY', date))?.data as { entryId?: string } | undefined;
        if (day?.entryId !== candidate) return 'conflict';
      }
      return 'ok';
    } catch (error) {
      if (!(error instanceof EditorialError)) throw error;
      const day = await store.get('DAY', date);
      if ((day?.version ?? 0) !== dayVersion || error.code === 'ALREADY_VISIBLE') return 'conflict';
      // Si se ocupó la candidata o dejó de reunir las reglas, considerar la que sigue.
      return 'rejected';
    }
  }

  async function resolve(
    date: IsoDate,
    { dryRun = false, allowFlexible = false }: ContingencyOptions = {},
  ): Promise<ContingencyOutcome> {
    if (!(await modelActive())) return { date, action: 'skipped', reason: 'modelo-inactivo' };
    if (date < publicationStart) return { date, action: 'skipped', reason: 'antes-de-publicar' };
    const status = await protectionStatus({ store, now: now() });
    const dayVersion = (await store.get('DAY', date))?.version ?? 0;
    const [assessment] = (
      await service.assessWindow({
        from: date,
        to: date,
        protectedThrough: status.protectedThrough,
      })
    ).dates as [DateAssessment];
    const base = { date, assessment };
    const reconcile = async (status: 'ok' | 'unavailable') => {
      if (dryRun || assessment.visible || assessment.availability !== status || !assessment.entryId)
        return;
      try {
        await service.reconcileAvailability(date, assessment.entryId, status);
      } catch (error) {
        if (!(error instanceof EditorialError) || error.code !== 'ALREADY_VISIBLE') throw error;
      }
    };
    if (assessment.status === 'ok') {
      await reconcile('ok');
      return { ...base, action: 'kept', step: 1, reason: 'valida' };
    }
    // Revisión o pieza faltante: decide Mati; reemplazar perdería una canción aprobada.
    if (assessment.status === 'review' || assessment.status === 'incomplete') {
      return { ...base, action: 'kept', step: 1, reason: `requiere-${assessment.status}` };
    }
    const causes = assessment.status === 'gap' ? [] : assessment.blocking;
    if (assessment.visible) return { ...base, action: 'none', reason: 'visible', causes };
    if (assessment.pinned || (!allowFlexible && !assessment.protected))
      await reconcile('unavailable');
    if (assessment.pinned) return { ...base, action: 'none', reason: 'fijada', causes };
    const protection = dateProtection(date, status.protectedThrough, now(), publicationStart);
    if (protection !== 'protected' && !allowFlexible) {
      return { ...base, action: 'none', reason: 'flexible', causes };
    }

    const current = assessment.entryId;
    const tried = new Set<string>(current ? [current] : []);
    for (const id of await bankIds()) {
      if (tried.has(id)) continue;
      tried.add(id);
      if (!(await usable(await entryOf(id), date))) continue;
      const result = await tryAssign(date, id, current, 2, causes, dryRun, dayVersion);
      if (result === 'conflict') return { ...base, action: 'none', reason: 'conflicto', causes };
      if (result === 'ok') {
        return replaced(base, 2, current, id, causes, dayVersion);
      }
    }
    for (const entry of await catalogCandidates(date, tried)) {
      const result = await tryAssign(date, entry.id, current, 3, causes, dryRun, dayVersion);
      if (result === 'conflict') return { ...base, action: 'none', reason: 'conflicto', causes };
      if (result === 'ok') return replaced(base, 3, current, entry.id, causes, dayVersion);
    }
    await reconcile('unavailable');
    return { ...base, action: 'none', step: 4, reason: 'sin-alternativa', causes };
  }

  function replaced(
    base: { date: IsoDate; assessment: DateAssessment },
    step: 2 | 3,
    from: string | undefined,
    to: string,
    causes: string[],
    dayVersion: number,
  ): ContingencyOutcome {
    return {
      ...base,
      action: 'replaced',
      step,
      reason: step === 2 ? 'banco' : 'catalogo',
      ...(from && { from }),
      to,
      causes,
      requestId: requestIdOf(base.date, from, to, causes, dayVersion),
    };
  }

  /** Resuelve las fechas firmes (protegidas y todavía no visibles). */
  async function resolveFirm(options: ContingencyOptions & { limit?: number } = {}) {
    if (!(await modelActive())) return [];
    const { protectedThrough } = await protectionStatus({ store, now: now() });
    const outcomes: ContingencyOutcome[] = [];
    let date = firstOpenDate(now(), publicationStart);
    for (; date <= protectedThrough; date = addDays(date, 1)) {
      if (options.limit !== undefined && outcomes.length >= options.limit) break;
      outcomes.push(await resolve(date, options));
    }
    return outcomes;
  }

  return { resolve, resolveFirm, bankIds };
}

export type Contingency = ReturnType<typeof createContingency>;

/** Primera fecha que todavía no es visible en ningún huso (UTC+14), y no antes del inicio. */
export function firstOpenDate(now: Date, publicationStart: IsoDate): IsoDate {
  const latest = new Date(now.getTime() + 14 * 3_600_000).toISOString().slice(0, 10);
  const next = addDays(latest, 1);
  return next < publicationStart ? publicationStart : next;
}

function daysBetween(a: IsoDate, b: IsoDate) {
  return (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;
}

/**
 * Mismo hecho, misma orden: repetir el reemplazo sobre la misma versión de la fecha devuelve
 * el resultado guardado. Si la fecha cambió después (Mati la reasignó y el problema volvió),
 * la versión es otra y la orden también, así que no se confunde con el incidente anterior.
 */
function requestIdOf(
  date: IsoDate,
  from: string | undefined,
  to: string,
  causes: string[],
  dayVersion: number,
) {
  const hash = createHash('sha256')
    .update([from ?? 'gap', to, causes.join('|'), String(dayVersion)].join('\n'))
    .digest('base64url')
    .slice(0, 22);
  return `cont_${date}_${hash}`;
}

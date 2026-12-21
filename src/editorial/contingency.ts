/**
 * Contingencia editorial: qué se publica en una fecha cuya edición ya no sirve.
 *
 * Orden fijo y determinista, sin IA: 1) la edición programada, si sigue siendo válida;
 * 2) el banco de reserva, en su orden, revalidando cada candidata; 3) una entrada aprobada
 * del catálogo que siga siendo elegible; 4) no publicar y avisar. Nunca aprueba pendientes,
 * nunca toca fijadas ni fechas visibles y nunca publica una edición incompleta. Es distinta
 * de la contingencia operativa v1.2.0, que no cambia.
 *
 * Cada candidata de los pasos 2 y 3 que pasa las reglas se resuelve bajo demanda en el momento
 * (el estado guardado no alcanza) y el ID resultante se descarta. `unavailable` o `ambiguous`
 * la descartan para esa fecha sin sacarla del banco; una falla técnica corta la evaluación de la
 * fecha sin consumir ni descartar nada, y el próximo tick la retoma. Si los respaldos se agotan
 * por indisponibilidad o ambigüedad, avisa con nivel crítico y sigue con los pasos 3 y 4.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { CatalogRepository } from '../catalog/repository.ts';
import type { PlaybackResolver, ResolutionError } from '../links/playback.ts';
import type { IsoDate } from '../shared/dates.ts';
import { addDays } from '../shared/dates.ts';
import type { TimeBudget } from '../shared/time-budget.ts';
import { SpotifyRequestBudgetExhaustedError } from '../spotify/errors.ts';
import { EDITORIAL_MARKER } from '../tracks/legacy-guard.ts';
import { createAlertService, type AlertService } from './alerts.ts';
import {
  blockUntil,
  extendSpotifyBlock,
  isBudgetError,
  isConfirmedUnavailable,
  linkKey,
  ownAvailability,
  playbackQueryFor,
  readSpotifyBlock,
  REQUEST_TIME_MS,
  REQUESTS_PER_RESOLUTION,
  type AvailabilityReason,
  type LinkWithAvailability,
} from './availability.ts';
import type { DateAssessment, EditorialService } from './service.ts';
import { EditorialError } from './service.ts';
import type { EditorialStore } from './store.ts';
import { RULES_VERSION, type EditorialEvent, type Entry } from './types.ts';
import { dateProtection, protectionStatus } from './weekly-close.ts';

export const BANK_KEY = { pk: 'BANK', date: 'current' } as const;
/** Cuántas candidatas del catálogo se ensayan como máximo por fecha. */
const MAX_CATALOG_TRIES = 20;
/** Cuántas candidatas del catálogo se resuelven bajo demanda como máximo por fecha. */
export const MAX_CATALOG_CHECKS = 7;
/** Tope de solicitudes de una instancia (un tick): los siete respaldos y siete del catálogo. */
export const DEFAULT_CONTINGENCY_MAX_REQUESTS = 14 * REQUESTS_PER_RESOLUTION;

export type ContingencyStep = 1 | 2 | 3 | 4;

/** Falla técnica que corta la evaluación de una fecha; `budget`: sin solicitudes ni tiempo. */
export type TechnicalStop = ResolutionError | 'budget';

/** Veredicto propio de una candidata descartada por su reproducción. */
export interface DiscardedCandidate {
  step: 2 | 3;
  /** Lugar en el banco (1 a 7) en el paso 2. */
  position?: number;
  entryId: string;
  verdict: 'unavailable' | 'ambiguous';
  reason: AvailabilityReason;
  /** `stored`: indisponibilidad ya confirmada en su enlace; `resolved`: resuelta ahora. */
  source: 'stored' | 'resolved';
}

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
  /** Lugar en el banco del respaldo usado (paso 2). */
  position?: number;
  /** Códigos que comprometieron la edición anterior. */
  causes?: string[];
  /** Candidatas descartadas por su reproducción, en el orden evaluado. */
  discarded?: DiscardedCandidate[];
  /** Los respaldos evaluados se agotaron por indisponibilidad o ambigüedad. */
  bankExhausted?: true;
  /** Falla técnica que cortó la evaluación: no se consumió ni descartó nada. */
  technical?: TechnicalStop;
  requestId?: string;
}

export interface ContingencyOptions {
  dryRun?: boolean;
  /** Fuera de la semana protegida solo se informa: lo flexible se resuelve al cerrar. */
  allowFlexible?: boolean;
}

type Playback =
  | { kind: 'available' }
  | { kind: 'discarded'; verdict: 'unavailable' | 'ambiguous'; reason: AvailabilityReason }
  | { kind: 'technical'; reason: TechnicalStop }
  /** Sin datos propios para consultar: la candidata no sirve, sin veredicto. */
  | { kind: 'skip' };

type Attempt =
  | { result: 'ok' | 'rejected' | 'conflict' }
  | { result: 'discarded'; verdict: 'unavailable' | 'ambiguous'; reason: AvailabilityReason }
  | { result: 'technical'; reason: TechnicalStop };

export function createContingency({
  store,
  service,
  catalog,
  resolver,
  now,
  publicationStart = '2027-01-01',
  budget,
  maxRequests = DEFAULT_CONTINGENCY_MAX_REQUESTS,
  alerts = createAlertService({ store, now }),
  newId = () => randomBytes(9).toString('base64url'),
}: {
  store: EditorialStore;
  service: EditorialService;
  catalog: Pick<CatalogRepository, 'getWork' | 'getArtist'>;
  resolver: PlaybackResolver;
  now: () => Date;
  publicationStart?: IsoDate;
  /** Presupuesto de tiempo de la invocación: cada solicitud exige su margen. */
  budget?: TimeBudget;
  /** Tope de solicitudes a Spotify de esta instancia (una por invocación del tick). */
  maxRequests?: number;
  alerts?: Pick<AlertService, 'raise' | 'resolve'>;
  newId?: () => string;
}) {
  let requests = 0;
  const beforeRequest = () => {
    budget?.ensure(REQUEST_TIME_MS, 'Spotify playback request');
    if (requests >= maxRequests) throw new SpotifyRequestBudgetExhaustedError();
    requests += 1;
  };

  const modelActive = async () =>
    (await store.get(EDITORIAL_MARKER.pk, EDITORIAL_MARKER.date)) !== null;

  async function bankIds(): Promise<string[]> {
    const bank = await store.get(BANK_KEY.pk, BANK_KEY.date);
    const ids = (bank?.data as { entryIds?: unknown } | undefined)?.entryIds;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  }

  /** Requisitos baratos antes de pedirle al servicio la evaluación completa. */
  async function usable(
    entry: Entry | undefined,
    date: IsoDate,
  ): Promise<'ok' | 'unusable' | 'stored-unavailable'> {
    if (!entry || entry.state !== 'approved' || entry.date) return 'unusable';
    if (!entry.selection || !entry.notesApproval) return 'unusable';
    if (entry.dateBound && entry.dateBound !== date) return 'unusable';
    const link = await store.get('LINK', linkKey(entry.recordingId));
    if (!link) return 'unusable';
    // Ya confirmada como no disponible: no se publicaría aunque hoy aparezca.
    return isConfirmedUnavailable(link.data as LinkWithAvailability, entry.recordingId)
      ? 'stored-unavailable'
      : 'ok';
  }

  async function entryOf(id: string) {
    return (await store.get('ENTRY', id))?.data as Entry | undefined;
  }

  /** Resuelve la candidata en el momento; el ID que devuelve el resolvedor no sale de aquí. */
  async function checkPlayback(entry: Entry): Promise<Playback> {
    const blocked = await readSpotifyBlock(store);
    if (blocked && blocked.getTime() > now().getTime()) {
      return { kind: 'technical', reason: 'rate-limited' };
    }
    if (maxRequests - requests < Math.min(REQUESTS_PER_RESOLUTION, maxRequests)) {
      return { kind: 'technical', reason: 'budget' };
    }
    const link = (await store.get('LINK', linkKey(entry.recordingId)))?.data as
      LinkWithAvailability | undefined;
    const query = link && (await playbackQueryFor(catalog, entry.workId, entry.recordingId, link));
    if (!query) return { kind: 'skip' };
    try {
      const resolution = await resolver.resolve(query, { beforeRequest });
      if (resolution.kind === 'available') return { kind: 'available' };
      if (resolution.kind === 'unavailable') {
        return { kind: 'discarded', verdict: 'unavailable', reason: resolution.reason };
      }
      if (resolution.kind === 'ambiguous') {
        return { kind: 'discarded', verdict: 'ambiguous', reason: 'ambiguous' };
      }
      if (resolution.error === 'rate-limited') {
        await extendSpotifyBlock(store, blockUntil(now().getTime(), resolution.retryAfterMs));
      }
      return { kind: 'technical', reason: resolution.error };
    } catch (error) {
      if (isBudgetError(error)) return { kind: 'technical', reason: 'budget' };
      return { kind: 'technical', reason: 'outage' };
    }
  }

  /** Candidatas del catálogo: más separación del artista, aprobada hace más, id. */
  async function catalogCandidates(date: IsoDate, excluded: Set<string>) {
    const entries: Entry[] = [];
    for (const item of await store.list('ENTRY')) {
      const entry = item.data as Entry;
      if (excluded.has(entry.id) || (await usable(entry, date)) !== 'ok') continue;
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
    candidate: Entry,
    current: string | undefined,
    step: 2 | 3,
    causes: string[],
    dryRun: boolean,
    dayVersion: number,
    position?: number,
  ): Promise<Attempt> {
    const options = {
      replace: current !== undefined,
      expectedEntryId: current ?? null,
      expectedVersion: dayVersion,
      contingency: { step, causes },
      ...(step === 2 && { fromBank: true }),
    };
    const where = position === undefined ? '' : `, respaldo ${position}`;
    const reason = `contingencia: paso ${step}${where}; causa ${causes.join(', ') || 'sin-edicion'}`;
    const rejected = async (error: unknown): Promise<Attempt> => {
      if (!(error instanceof EditorialError)) throw error;
      const day = await store.get('DAY', date);
      if ((day?.version ?? 0) !== dayVersion || error.code === 'ALREADY_VISIBLE') {
        return { result: 'conflict' };
      }
      // Si se ocupó la candidata o dejó de reunir las reglas, considerar la que sigue.
      return { result: 'rejected' };
    };
    try {
      // Primero las reglas (sin Spotify); solo lo que las pasa se resuelve.
      await service.assign(date, candidate.id, options, { actor: 'system', dryRun: true, reason });
    } catch (error) {
      return rejected(error);
    }
    const playback = await checkPlayback(candidate);
    if (playback.kind === 'skip') return { result: 'rejected' };
    if (playback.kind === 'technical') return { result: 'technical', reason: playback.reason };
    if (playback.kind === 'discarded') {
      return { result: 'discarded', verdict: playback.verdict, reason: playback.reason };
    }
    if (dryRun) return { result: 'ok' };
    try {
      const outcome = await service.assign(date, candidate.id, options, {
        actor: 'system',
        reason,
        requestId: requestIdOf(date, current, candidate.id, causes, dayVersion, position),
      });
      // Una orden repetida devuelve lo guardado: solo vale si la fecha sigue con la candidata.
      if (outcome.replayed) {
        const day = (await store.get('DAY', date))?.data as { entryId?: string } | undefined;
        if (day?.entryId !== candidate.id) return { result: 'conflict' };
      }
      return { result: 'ok' };
    } catch (error) {
      return rejected(error);
    }
  }

  async function resolve(
    date: IsoDate,
    { dryRun = false, allowFlexible = false }: ContingencyOptions = {},
  ): Promise<ContingencyOutcome> {
    if (!(await modelActive())) return { date, action: 'skipped', reason: 'modelo-inactivo' };
    if (date < publicationStart) return { date, action: 'skipped', reason: 'antes-de-publicar' };
    const outcome = await evaluate(date, dryRun, allowFlexible);
    if (!dryRun) await report(outcome);
    return outcome;
  }

  async function evaluate(
    date: IsoDate,
    dryRun: boolean,
    allowFlexible: boolean,
  ): Promise<ContingencyOutcome> {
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
    const discarded: DiscardedCandidate[] = [];
    const stop = (reason: TechnicalStop): ContingencyOutcome => ({
      ...base,
      action: 'none',
      reason: 'falla-tecnica',
      causes,
      technical: reason,
      ...(discarded.length > 0 && { discarded }),
    });
    const conflict = (): ContingencyOutcome => ({
      ...base,
      action: 'none',
      reason: 'conflicto',
      causes,
      ...(discarded.length > 0 && { discarded }),
    });

    // Paso 2: los respaldos en su orden, hasta encontrar uno disponible o agotarlos.
    for (const [index, id] of (await bankIds()).entries()) {
      const position = index + 1;
      if (tried.has(id)) continue;
      tried.add(id);
      const entry = await entryOf(id);
      const state = await usable(entry, date);
      if (state === 'stored-unavailable' && entry) {
        const link = (await store.get('LINK', linkKey(entry.recordingId)))?.data as
          LinkWithAvailability | undefined;
        const last = ownAvailability(link, entry.recordingId)?.lastReason;
        discarded.push({
          step: 2,
          position,
          entryId: id,
          verdict: 'unavailable',
          reason: last === 'not-playable' ? 'not-playable' : 'not-found',
          source: 'stored',
        });
        continue;
      }
      if (state !== 'ok' || !entry) continue;
      const attempt = await tryAssign(
        date,
        entry,
        current,
        2,
        causes,
        dryRun,
        dayVersion,
        position,
      );
      if (attempt.result === 'technical') return stop(attempt.reason);
      if (attempt.result === 'conflict') return conflict();
      if (attempt.result === 'discarded') {
        const { verdict, reason } = attempt;
        discarded.push({ step: 2, position, entryId: id, verdict, reason, source: 'resolved' });
        continue;
      }
      if (attempt.result === 'ok') {
        return replaced(base, 2, current, id, causes, dayVersion, discarded, position);
      }
    }
    // El banco no dio ninguna sustituta usable (por reproducción, reglas editoriales o vacío):
    // alerta crítica aunque el catálogo aprobado todavía ofrezca una.
    const bankExhausted = true;

    // Paso 3: solo entradas ya aprobadas, comprobadas bajo demanda con las mismas reglas.
    let checks = 0;
    for (const entry of await catalogCandidates(date, tried)) {
      if (checks >= MAX_CATALOG_CHECKS) break;
      const attempt = await tryAssign(date, entry, current, 3, causes, dryRun, dayVersion);
      if (attempt.result === 'technical') {
        return { ...stop(attempt.reason), ...(bankExhausted && { bankExhausted: true }) };
      }
      if (attempt.result === 'conflict') {
        return { ...conflict(), ...(bankExhausted && { bankExhausted: true }) };
      }
      if (attempt.result === 'discarded') {
        checks += 1;
        const { verdict, reason } = attempt;
        discarded.push({ step: 3, entryId: entry.id, verdict, reason, source: 'resolved' });
        continue;
      }
      if (attempt.result === 'ok') {
        return {
          ...replaced(base, 3, current, entry.id, causes, dayVersion, discarded),
          ...(bankExhausted && { bankExhausted: true }),
        };
      }
    }
    await reconcile('unavailable');
    return {
      ...base,
      action: 'none',
      step: 4,
      reason: 'sin-alternativa',
      causes,
      ...(discarded.length > 0 && { discarded }),
      ...(bankExhausted && { bankExhausted: true }),
    };
  }

  function replaced(
    base: { date: IsoDate; assessment: DateAssessment },
    step: 2 | 3,
    from: string | undefined,
    to: string,
    causes: string[],
    dayVersion: number,
    discarded: DiscardedCandidate[],
    position?: number,
  ): ContingencyOutcome {
    return {
      ...base,
      action: 'replaced',
      step,
      reason: step === 2 ? 'banco' : 'catalogo',
      ...(from && { from }),
      to,
      ...(position !== undefined && { position }),
      causes,
      ...(discarded.length > 0 && { discarded }),
      requestId: requestIdOf(base.date, from, to, causes, dayVersion, position),
    };
  }

  /**
   * Deja registro de los descartes (veredictos propios, sin datos del proveedor) y abre o cierra
   * los avisos de la fecha: banco agotado (crítico) y falla técnica que impide reemplazar.
   */
  async function report(outcome: ContingencyOutcome) {
    const { date } = outcome;
    if (outcome.discarded && outcome.discarded.length > 0) {
      const at = now().toISOString();
      const event: EditorialEvent = {
        id: `evt_${newId()}`,
        at,
        actor: 'system',
        action: 'availability-checked',
        requestId: `cont_check_${newId()}`,
        date,
        reason: 'contingencia: candidatas descartadas por su reproducción',
        after: {
          discarded: outcome.discarded,
          ...(outcome.action === 'replaced' && {
            used: {
              step: outcome.step,
              entryId: outcome.to,
              ...(outcome.position !== undefined && { position: outcome.position }),
            },
          }),
          ...(outcome.technical && { technical: outcome.technical }),
        },
        rulesVersion: RULES_VERSION,
      };
      await store.transact([
        {
          type: 'put',
          item: {
            pk: `EVENT#${at.slice(0, 4)}`,
            date: `${at}#${event.id}`,
            version: 1,
            data: event,
          },
        },
      ]);
    }
    if (outcome.bankExhausted) {
      const discarded = (outcome.discarded ?? []).filter((d) => d.step === 2);
      await alerts.raise({
        kind: 'bank-exhausted',
        key: `bank-exhausted#${date}`,
        level: 'critical',
        date,
        summary: `${date}: el banco no tiene ningún respaldo usable para reemplazar la edición`,
        detail: {
          unavailable: discarded.filter((d) => d.verdict === 'unavailable').length,
          ambiguous: discarded.filter((d) => d.verdict === 'ambiguous').length,
          action: outcome.action,
          ...(outcome.step !== undefined && { step: outcome.step }),
        },
      });
    } else if (outcome.action !== 'none' || outcome.reason !== 'falla-tecnica') {
      await alerts.resolve(`bank-exhausted#${date}`, 'la fecha ya no necesita el banco agotado');
    }
    const technical = outcome.technical;
    if (technical && technical !== 'budget' && technical !== 'rate-limited') {
      await alerts.raise({
        kind: 'contingency-check-failed',
        key: `contingency-check-failed#${date}`,
        level: 'operational',
        date,
        summary: `${date}: la contingencia no pudo comprobar la reproducción (${technical}); se reintenta`,
        detail: { reason: technical },
      });
    } else if (!technical) {
      await alerts.resolve(`contingency-check-failed#${date}`, 'la contingencia volvió a evaluar');
    }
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
 * El lugar del respaldo entra en la orden porque también figura en su motivo.
 */
function requestIdOf(
  date: IsoDate,
  from: string | undefined,
  to: string,
  causes: string[],
  dayVersion: number,
  position?: number,
) {
  const hash = createHash('sha256')
    .update(
      [
        from ?? 'gap',
        to,
        causes.join('|'),
        String(dayVersion),
        ...(position === undefined ? [] : [`bank:${position}`]),
      ].join('\n'),
    )
    .digest('base64url')
    .slice(0, 22);
  return `cont_${date}_${hash}`;
}

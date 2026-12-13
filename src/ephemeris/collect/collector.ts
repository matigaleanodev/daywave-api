/**
 * Recopilación mensual de efemérides desde MusicBrainz y Wikidata (sesión 08, hilo 2).
 *
 * Una corrida por mes editorial, repartida en tantas invocaciones del tick como haga falta:
 * recorre los objetivos del catálogo en orden de clave, consulta por lotes solo los que lo
 * necesitan, entrega las observaciones contrastadas al dominio y guarda el avance. Es reanudable
 * (cursor), idempotente (requestId determinista por objetivo) y acotada (tiempo y pedidos).
 * Un proveedor caído no invalida nada: el objetivo se reintenta más tarde.
 */
import { createHash } from 'node:crypto';
import type { CatalogRepository } from '../../catalog/repository.ts';
import { EditorialError } from '../../editorial/service.ts';
import { WIKIDATA_BATCH } from '../../catalog/sources/wikidata.ts';
import {
  EditorialConflictError,
  type EditorialStore,
  type Item,
  type Write,
} from '../../editorial/store.ts';
import { addDays, getEditorialDate, type IsoDate } from '../../shared/dates.ts';
import { TimeBudgetExhaustedError, type TimeBudget } from '../../shared/time-budget.ts';
import {
  ephemerisId,
  identityOf,
  occurrencesBetween,
  type Ephemeris,
  type Subject,
} from '../model.ts';
import type { IngestItem, Observation } from './contract.ts';
import { horizonWindow, type DateWindow } from './partial-date.ts';
import { probeTargets, requestsFor, type CollectorSources } from './probe.ts';
import { buildTargets, ephemerisIdsOf, fingerprintOf, type Target } from './targets.ts';

export const COLLECTION_PARTITION = 'JOB';
export const SCAN_PARTITION = 'EPHSCAN';
/** Una entidad ya consultada se vuelve a mirar a lo sumo una vez por año, salvo novedades. */
export const RESCAN_AFTER_DAYS = 365;
/** Tras una caída de proveedor, la corrida espera antes de volver a pedir. */
export const RETRY_AFTER_MS = 30 * 60_000;
/**
 * Ticks seguidos en que un mismo objetivo puede fallar antes de saltearlo este mes (sin marca:
 * el mes siguiente se vuelve a consultar). Evita que un objetivo trabe la corrida para siempre.
 */
export const MAX_TARGET_FAILURES = 3;
/** Duración prevista de un pedido (cola por host de 1 a 1,1 s más la respuesta). */
export const DEFAULT_REQUEST_MS = 2_000;
/** Margen para guardar el avance (una transacción) al final de cada lote. */
const COMMIT_MS = 1_000;

export const collectionKey = (month: string) => `EPHCOLLECT#${month}`;

export interface CollectionCounts {
  /** Objetivos del catálogo al empezar el mes. */
  targets: number;
  queried: number;
  skipped: number;
  unavailable: number;
  observations: number;
  newFound: number;
  knownFound: number;
  /** Observaciones que el dominio rechazó por inválidas. */
  invalid: number;
  /** Verificadas que dejaron de serlo: el paso de reverificación revisa sus reservas. */
  lostValidity: number;
  runs: number;
}

/** Estado de la corrida del mes (`JOB/EPHCOLLECT#YYYY-MM`); lo lee el estado de recopilación. */
export interface CollectionState {
  month: string;
  /** Ventana fija del mes: lo pendiente que cae aquí se vuelve a consultar. */
  window: DateWindow;
  status: 'running' | 'completed';
  /** Clave del último objetivo terminado. */
  cursor?: string;
  counts: CollectionCounts;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  retryAfter?: string;
  lastError?: { at: string; detail: string };
  /** Objetivo que detuvo la corrida y en cuántos ticks seguidos falló. */
  failures?: { key: string; count: number };
  version: number;
}

interface ScanMarker {
  checkedAt: string;
  fingerprint: string;
  /** Tipos de efeméride que salieron de la consulta. */
  found: string[];
}

export interface IngestCommand {
  /** Determinista por mes, objetivo e identidad externa: repetir el ingreso no duplica. */
  requestId: string;
  actor: 'system';
  /** Ventana del mes: el dominio clasifica las ocurrencias que caen en ella. */
  horizon: DateWindow;
}

/** Puerto de ingreso del dominio (`EphemerisService.ingest`): respeta decisiones de Mati. */
export type EphemerisIngest = (
  observations: Observation[],
  command: IngestCommand,
) => Promise<{ items: Pick<IngestItem, 'outcome' | 'lostValidity'>[] }>;

export interface CollectorDeps {
  store: EditorialStore;
  catalog: Pick<CatalogRepository, 'listWorks' | 'getArtist'>;
  sources: CollectorSources;
  listEphemerides(): Promise<Ephemeris[]>;
  ingest: EphemerisIngest;
}

export interface CollectRunOptions {
  now: Date;
  budget: TimeBudget;
  /** Pedidos externos que esta invocación puede hacer como máximo. */
  maxRequests: number;
  requestMs?: number;
}

export interface CollectRunResult {
  status: 'ok' | 'partial' | 'skipped';
  more: boolean;
  /** Solo contadores: nunca títulos, artistas ni consultas. */
  counts: Record<string, number>;
  reason?: 'completed' | 'retry-later' | 'budget' | 'source-unavailable' | 'conflict';
}

const emptyCounts = (): CollectionCounts => ({
  targets: 0,
  queried: 0,
  skipped: 0,
  unavailable: 0,
  observations: 0,
  newFound: 0,
  knownFound: 0,
  invalid: 0,
  lostValidity: 0,
  runs: 0,
});

const monthOf = (now: Date) => getEditorialDate(now).slice(0, 7);

export async function readCollectionStatus(
  store: Pick<EditorialStore, 'get'>,
  now: Date,
): Promise<CollectionState | null> {
  const item = await store.get(COLLECTION_PARTITION, collectionKey(monthOf(now)));
  if (!item) return null;
  const state: Partial<Item> = { ...item };
  delete state.pk;
  delete state.date;
  return state as unknown as CollectionState;
}

const requestIdOf = (month: string, target: Target) =>
  `ephc_${month.replace('-', '')}_${createHash('sha256')
    .update(`${target.key}|${fingerprintOf(target)}`)
    .digest('base64url')
    .slice(0, 16)}`;

const idOf = (observation: Observation) =>
  ephemerisId(identityOf({ kind: observation.kind, ...observation.subject } as Subject));

/** Si el objetivo necesita consultarse este mes. */
function isDue(
  target: Target,
  marker: ScanMarker | undefined,
  records: Map<string, Ephemeris>,
  window: DateWindow,
  today: IsoDate,
): boolean {
  if (!marker || marker.fingerprint !== fingerprintOf(target)) return true;
  if (addDays(marker.checkedAt.slice(0, 10), RESCAN_AFTER_DAYS) <= today) return true;
  return ephemerisIdsOf(target).some((id) => {
    const eph = records.get(id);
    return (
      eph?.status === 'pending' &&
      eph.statusBasis === 'automatic' &&
      occurrencesBetween(eph, window.from, window.to).length > 0
    );
  });
}

/** Lote más grande (≤ 50) que entra en los pedidos y el tiempo que quedan. */
function batchSize(
  type: Target['type'],
  available: number,
  requestsLeft: number,
  budget: TimeBudget,
  requestMs: number,
): number {
  const sample = { type } as Target;
  for (let n = Math.min(available, WIKIDATA_BATCH); n > 0; n--) {
    const requests = requestsFor(Array.from({ length: n }, () => sample));
    if (requests > requestsLeft) continue;
    try {
      budget.ensure(requests * requestMs + COMMIT_MS, 'ephemeris collection batch');
      return n;
    } catch (error) {
      if (!(error instanceof TimeBudgetExhaustedError)) throw error;
    }
  }
  return 0;
}

/** Avance de una invocación y su guardado condicional por versión. */
class Progress {
  readonly run = emptyCounts();
  #saved = emptyCounts();
  #writes: Write[] = [];
  #state: CollectionState;
  #absent: boolean;
  #counted = false;
  cursor: string | undefined;
  error: { at: string; detail: string } | undefined;
  failures: CollectionState['failures'];

  readonly store: EditorialStore;
  readonly now: Date;

  constructor(store: EditorialStore, state: CollectionState, absent: boolean, now: Date) {
    this.store = store;
    this.now = now;
    this.#state = state;
    this.#absent = absent;
    this.cursor = state.cursor;
    this.failures = state.failures;
  }

  /** El cursor pasa el objetivo: deja de contar como el que viene fallando. */
  pass(target: Target) {
    this.cursor = target.key;
    if (this.failures?.key === target.key) this.failures = undefined;
  }

  get state() {
    return this.#state;
  }

  mark(target: Target, found: string[], previous: Item | undefined) {
    this.#writes.push({
      type: 'put',
      item: {
        pk: SCAN_PARTITION,
        date: target.key,
        checkedAt: this.now.toISOString(),
        fingerprint: fingerprintOf(target),
        found,
        version: (previous?.version ?? 0) + 1,
      },
      expect: previous?.version ?? 'absent',
    });
    this.pass(target);
  }

  /** Guarda marcas y avance en una escritura; `false` si otra corrida cambió el estado. */
  async save(completed = false): Promise<boolean> {
    const changed =
      this.#writes.length > 0 ||
      this.cursor !== this.#state.cursor ||
      completed ||
      this.error !== undefined ||
      this.failures !== this.#state.failures ||
      this.run.skipped !== this.#saved.skipped;
    if (!changed) return true;
    const at = this.now.toISOString();
    const counts = { ...this.#state.counts };
    for (const key of Object.keys(this.run) as (keyof CollectionCounts)[]) {
      if (key !== 'targets' && key !== 'runs') counts[key] += this.run[key] - this.#saved[key];
    }
    if (!this.#counted) counts.runs++;
    const rest = { ...this.#state };
    delete rest.retryAfter;
    delete rest.failures;
    const next: CollectionState = {
      ...rest,
      counts,
      updatedAt: at,
      ...(this.cursor !== undefined && { cursor: this.cursor }),
      ...(this.failures && { failures: this.failures }),
      ...(completed && { status: 'completed' as const, completedAt: at }),
      ...(this.error && {
        lastError: this.error,
        retryAfter: new Date(this.now.getTime() + RETRY_AFTER_MS).toISOString(),
      }),
      version: this.#state.version + 1,
    };
    try {
      await this.store.transact([
        ...this.#writes,
        {
          type: 'put',
          item: { ...next, pk: COLLECTION_PARTITION, date: collectionKey(next.month) },
          expect: this.#absent ? 'absent' : this.#state.version,
        },
      ]);
    } catch (caught) {
      if (caught instanceof EditorialConflictError) return false;
      throw caught;
    }
    this.#state = next;
    this.#writes = [];
    this.#absent = false;
    this.#counted = true;
    this.#saved = { ...this.run };
    return true;
  }
}

export async function collectEphemerides(
  deps: CollectorDeps,
  { now, budget, maxRequests, requestMs = DEFAULT_REQUEST_MS }: CollectRunOptions,
): Promise<CollectRunResult> {
  const month = monthOf(now);
  const at = now.toISOString();
  const today = getEditorialDate(now);
  const stored = await readCollectionStatus(deps.store, now);
  if (stored?.status === 'completed') {
    return { status: 'skipped', more: false, counts: {}, reason: 'completed' };
  }
  if (stored?.retryAfter && stored.retryAfter > at) {
    return { status: 'skipped', more: true, counts: {}, reason: 'retry-later' };
  }

  const targets = await buildTargets(deps.catalog);
  const progress = new Progress(
    deps.store,
    stored
      ? { ...stored, counts: { ...emptyCounts(), ...stored.counts } }
      : {
          month,
          window: horizonWindow(now),
          status: 'running',
          counts: { ...emptyCounts(), targets: targets.length },
          startedAt: at,
          updatedAt: at,
          version: 0,
        },
    !stored,
    now,
  );
  const { window } = progress.state;
  const records = new Map((await deps.listEphemerides()).map((eph) => [eph.id, eph]));
  const markers = new Map((await deps.store.list(SCAN_PARTITION)).map((m) => [m.date, m]));
  const due = (target: Target) =>
    isDue(target, markers.get(target.key) as ScanMarker | undefined, records, window, today);
  const pending = targets.filter((t) => !progress.cursor || t.key > progress.cursor);
  const { run } = progress;

  let stop: CollectRunResult['reason'];
  let failure: unknown;
  /** Otra corrida guardó el estado primero: esta no escribe más. */
  let lost = false;
  let i = 0;
  while (i < pending.length && !stop) {
    const target = pending[i]!;
    if (!due(target)) {
      run.skipped++;
      progress.pass(target);
      i++;
      continue;
    }
    // Lote: objetivos consecutivos del mismo tipo que necesitan consulta. El objetivo que viene
    // fallando va solo, para no arrastrar al resto (ni una consulta de Wikidata demasiado grande).
    let end = i;
    while (end < pending.length && pending[end]!.type === target.type && due(pending[end]!)) end++;
    const isolate = progress.failures?.key === target.key;
    const size = batchSize(target.type, isolate ? 1 : end - i, maxRequests, budget, requestMs);
    if (size === 0) {
      stop = 'budget';
      break;
    }
    const batch = pending.slice(i, i + size);
    maxRequests -= requestsFor(batch);
    const outcomes = await probeTargets(batch, deps.sources);

    for (const item of batch) {
      const outcome = outcomes.get(item.key);
      if (outcome?.status !== 'ok') {
        // Sin plazo para pedir no es una caída: se sigue en el próximo tick, sin esperar.
        if (deps.sources.exhausted?.()) {
          stop = 'budget';
          break;
        }
        run.unavailable++;
        const count = progress.failures?.key === item.key ? progress.failures.count + 1 : 1;
        if (count >= MAX_TARGET_FAILURES) {
          // Se saltea este mes sin marca ni ingreso: nada verificado se invalida.
          progress.pass(item);
          continue;
        }
        progress.failures = { key: item.key, count };
        stop = 'source-unavailable';
        progress.error = { at, detail: outcome?.detail ?? 'no-outcome' };
        break;
      }
      if (outcome.observations.length > 0) {
        try {
          const { items } = await deps.ingest(outcome.observations, {
            requestId: requestIdOf(month, item),
            actor: 'system',
            horizon: window,
          });
          run.invalid += items.filter((i) => i.outcome === 'invalid').length;
          run.lostValidity += items.filter((i) => i.lostValidity).length;
        } catch (caught) {
          stop = 'conflict';
          const contention =
            caught instanceof EditorialConflictError ||
            (caught instanceof EditorialError && caught.code === 'VERSION_CONFLICT');
          if (!contention) failure = caught;
          break;
        }
      }
      run.queried++;
      run.observations += outcome.observations.length;
      for (const observation of outcome.observations) {
        if (records.has(idOf(observation))) run.knownFound++;
        else run.newFound++;
      }
      progress.mark(
        item,
        outcome.observations.map((o) => o.kind),
        markers.get(item.key),
      );
    }
    i += batch.length;
    if (!stop && !(await progress.save())) {
      stop = 'conflict';
      lost = true;
    }
  }

  const done = !stop && i >= pending.length;
  if (!lost && !(await progress.save(done))) stop = 'conflict';
  if (failure) throw failure;

  const counts: Partial<CollectionCounts> = { ...run };
  delete counts.targets;
  delete counts.runs;
  if (done && !stop) return { status: 'ok', more: false, counts };
  return { status: 'partial', more: true, counts, reason: stop ?? 'budget' };
}

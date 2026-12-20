import { randomUUID } from 'node:crypto';
import type { ResolutionError, ResolveScope } from '../links/playback.ts';
import type { IsoDate } from '../shared/dates.ts';
import { DEFAULT_HTTP_POLICY } from '../shared/resilient-fetch.ts';
import {
  AmbiguousSpotifyWriteError,
  type SpotifyPlaylistClient,
  type WriteGuard,
} from '../spotify/playlist-client.ts';
import { findIncompleteFields } from '../tracks/completeness.ts';
import { PUBLICATION_START_DATE } from '../tracks/publication.ts';
import { readAllTracks } from '../tracks/read-all.ts';
import type { TrackRepository } from '../tracks/repository.ts';
import type { DailyTrack } from '../tracks/types.ts';
import { extraKey, type ExtraPlaylistSource, type PlaylistExtra } from './extras.ts';
import {
  isExtraEligibleForPlaylist,
  lastEligibleDate,
  playlistDescription,
  playlistName,
  playlistYear,
} from './eligibility.ts';
import type { EditionResolution, PlaylistEdition, ResolveEdition } from './resolve-edition.ts';
import { syncedKey, type PlaylistStateRepository, type SyncedEntry } from './state.ts';

export interface SyncDependencies {
  /** Solo lectura. */
  tracks: Pick<TrackRepository, 'list'>;
  /** Solo lectura. Sin fuente, la sincronización solo considera las ediciones ordinarias. */
  extras?: ExtraPlaylistSource;
  state: PlaylistStateRepository;
  playlists: SpotifyPlaylistClient;
  /**
   * Resuelve una edición en el momento (catálogo propio + `LINK` propio). El ID que devuelve se
   * usa solo en memoria durante la ejecución y nunca se guarda ni se informa.
   */
  resolveEdition: ResolveEdition;
  now: () => Date;
}

export interface SyncOptions {
  /** Calcula y informa sin crear ni modificar nada en Spotify ni en el estado local. */
  dryRun?: boolean;
  /**
   * Instante absoluto (epoch ms) en que la Lambda deja de ejecutarse. El presupuesto de escritura
   * es el menor entre el vencimiento del candado y este valor.
   */
  deadlineMs?: number;
  /** Tope de resoluciones de la ejecución, para todas las playlists (`MAX_RESOLUTIONS_PER_RUN`). */
  maxResolutions?: number;
}

type ResolvedVerdict = 'unavailable' | 'ambiguous';

export interface DriftEntry {
  /** Edición ya registrada (fecha o `fecha#id`). */
  key: string;
  /**
   * `not-in-playlist`: su canción resuelta hoy no está en la playlist (se quitó a mano o la
   * resolución cambió). `unavailable`, `ambiguous` o `unlinked`: no se pudo comprobar.
   */
  verdict: 'not-in-playlist' | ResolvedVerdict | 'unlinked';
}

export interface YearSyncReport {
  year: number;
  playlistId: string | null;
  /** Dry-run sin playlist registrada: se crearía (o reutilizaría) al sincronizar. */
  wouldCreatePlaylist: boolean;
  /**
   * Ediciones agregadas (o que se agregarían en dry-run), en orden cronológico. Cada clave es la
   * fecha de una ordinaria o `fecha#id` de una extraordinaria.
   */
  added: string[];
  /** Ediciones cuya canción ya estaba en la playlist: se registran sin escribir. */
  adopted: string[];
  /** Resuelven a la misma canción que otra edición agregada en esta ejecución: va una sola vez. */
  shared: string[];
  /** No disponibles o ambiguas: no se agregan ni se registran; se reintentan en otra ejecución. */
  unresolved: { key: string; verdict: ResolvedVerdict }[];
  /** Pendientes sin resolver por el tope de resoluciones o de tiempo: quedan para la próxima. */
  deferred: string[];
  /** Tardías agregadas al final porque no se pudo ubicar su vecina posterior ya sincronizada. */
  appendedOutOfOrder: string[];
  /**
   * Ediciones registradas que ya no se encuentran en la playlist (o no se pudieron comprobar).
   * Revisión manual: la sincronización nunca quita nada ni las vuelve a agregar sola.
   */
  drift: DriftEntry[];
  /**
   * Falla técnica del resolvedor. En `pending` el año se cortó sin escribir ni registrar nada; en
   * `drift` solo se interrumpió el control de deriva, después de escribir. Se reintenta en la
   * próxima ejecución.
   */
  interrupted?: { stage: 'pending' | 'drift'; verdict: ResolutionError };
  /** Ítems físicos de la playlist leídos antes de escribir (incluye los ajenos). */
  playlistItems: number;
}

export interface SyncReport {
  /** Última fecha elegible según el reloj: nada posterior se toca. */
  lastEligible: IsoDate;
  dryRun: boolean;
  years: YearSyncReport[];
  /** Ordinarias elegibles pero incompletas: no se agregan hasta corregirlas. */
  skippedIncomplete: string[];
  /** Elegibles sin grabación propia, sin obra en el catálogo o sin `LINK` propio. */
  skippedUnlinked: string[];
  /** Años omitidos porque otra ejecución tiene el candado vigente. */
  skippedLocked: number[];
}

/** Vence solo si la ejecución muere; la función dura como máximo 120 s. */
export const LOCK_TTL_MS = 5 * 60 * 1000;
/**
 * Margen antes del vencimiento: ninguna escritura empieza si el candado vence en menos que esto
 * (una escritura en vuelo puede tardar hasta su timeout). Así nunca se escribe con el candado perdido.
 */
export const LEASE_SAFETY_MS = 30_000;
/** Ninguna resolución empieza con menos de esto hasta el límite: el resto es para leer y escribir. */
export const RESOLUTION_RESERVE_MS = 2 * LEASE_SAFETY_MS;
/** Tope de resoluciones por ejecución: un atraso se pone al día de a tandas, nunca de golpe. */
export const MAX_RESOLUTIONS_PER_RUN = 40;
/** Ediciones registradas que se vuelven a comprobar por año y ejecución, en rotación diaria. */
export const DRIFT_CHECKS_PER_RUN = 5;

const DAY_MS = 86_400_000;

// Una escritura en vuelo dura como máximo su timeout: el margen tiene que superarlo.
if (LEASE_SAFETY_MS <= DEFAULT_HTTP_POLICY.timeoutMs) {
  throw new Error('LEASE_SAFETY_MS must exceed the write timeout');
}

/** Una escritura no puede empezar sin margen: el candado o la Lambda vencen antes de que termine. */
export class WriteBudgetExhaustedError extends Error {
  constructor(year: number) {
    super(`Write budget for ${year} exhausted: aborting before writing`);
    this.name = 'WriteBudgetExhaustedError';
  }
}

/** Corta una resolución en curso cuando ya no queda tiempo; la edición queda para después. */
class ResolutionTimeExhaustedError extends Error {
  constructor() {
    super('No time left to resolve editions');
    this.name = 'ResolutionTimeExhaustedError';
  }
}

/**
 * Guard de escritura: lanza si un intento que empieza en `startsInMs` no deja al menos
 * `LEASE_SAFETY_MS` antes del límite (el menor entre candado y deadline de la Lambda).
 */
function createWriteGuard(year: number, now: () => Date, limitMs: number): WriteGuard {
  return (startsInMs) => {
    if (limitMs - (now().getTime() + startsInMs) < LEASE_SAFETY_MS) {
      throw new WriteBudgetExhaustedError(year);
    }
  };
}

/** Una edición elegible y resoluble, con su lugar cronológico. */
interface PlaylistItem extends PlaylistEdition {
  /** Instante de publicación de la extraordinaria (epoch ms). */
  publishAtMs?: number;
  /**
   * Orden cronológico comparable como texto: la ordinaria de una fecha va primero y después sus
   * extraordinarias, por instante de publicación y, a igual instante, por identificador.
   */
  order: string;
}

/** Elegible antes de saber si tiene grabación propia. */
type Candidate = Omit<PlaylistItem, 'workId' | 'recordingId'> & {
  workId?: string | undefined;
  recordingId?: string | undefined;
};

const ordinaryItem = (track: DailyTrack): Candidate => ({
  key: track.date,
  date: track.date,
  order: `${track.date}|0`,
  workId: track.workId,
  recordingId: track.recordingId,
});

function extraItem(extra: PlaylistExtra, publishAtMs: number): Candidate {
  return {
    key: extraKey(extra.date, extra.id),
    date: extra.date,
    extraId: extra.id,
    publishAtMs,
    order: `${extra.date}|1|${new Date(publishAtMs).toISOString()}|${extra.id}`,
    workId: extra.workId,
    recordingId: extra.recordingId,
  };
}

const isLinked = (item: Candidate): item is PlaylistItem =>
  Boolean(item.workId) && Boolean(item.recordingId);

/** Campos que la completitud todavía puede exigir y que la playlist ya no usa (cero persistencia). */
const LEGACY_SPOTIFY_FIELDS = new Set(['spotifyTrackId', 'spotifyUrl']);
const isIncomplete = (track: DailyTrack) =>
  findIncompleteFields(track).some((field) => !LEGACY_SPOTIFY_FIELDS.has(field));

/**
 * Última barrera: aunque el filtro de elegibilidad falle, nada futuro llega a una playlist
 * pública. Una playlist pública con canciones futuras las revelaría a todos. Una extraordinaria
 * además tiene que haber llegado a su instante de publicación.
 */
function assertEligible(
  items: readonly PlaylistItem[],
  lastEligible: IsoDate,
  nowMs: number,
): void {
  const offending = items.find(
    (item) =>
      item.date > lastEligible ||
      item.date < PUBLICATION_START_DATE ||
      (item.extraId !== undefined && !((item.publishAtMs ?? Infinity) <= nowMs)),
  );
  if (offending) {
    throw new Error(`Refusing to add ${offending.key} to a playlist: it is not eligible yet`);
  }
}

type Attempt = EditionResolution | { kind: 'deferred' };

/**
 * Resoluciones del año: cada edición se resuelve a lo sumo una vez por ejecución, dentro del tope
 * global y sin empezar ninguna si el tiempo que queda es el reservado para leer y escribir.
 */
function createYearResolver(
  resolveEdition: ResolveEdition,
  budget: { remaining: number },
  now: () => Date,
  limitMs: number,
) {
  const cache = new Map<string, EditionResolution>();
  const hasTime = () => limitMs - now().getTime() >= RESOLUTION_RESERVE_MS;
  const scope: ResolveScope = {
    beforeRequest: () => {
      if (!hasTime()) throw new ResolutionTimeExhaustedError();
    },
  };
  return {
    resolved: (key: string) => cache.has(key),
    async resolve(item: PlaylistItem): Promise<Attempt> {
      const cached = cache.get(item.key);
      if (cached) return cached;
      if (budget.remaining <= 0 || !hasTime()) return { kind: 'deferred' };
      budget.remaining -= 1;
      const { key, date, extraId, workId, recordingId } = item;
      try {
        const resolution = await resolveEdition(
          { key, date, ...(extraId !== undefined && { extraId }), workId, recordingId },
          scope,
        );
        cache.set(key, resolution);
        return resolution;
      } catch (error) {
        if (error instanceof ResolutionTimeExhaustedError) return { kind: 'deferred' };
        throw error;
      }
    },
  };
}

/** Una edición a agregar, con su ID solo en memoria. */
interface Resolved {
  item: PlaylistItem;
  trackId: string;
  /** ID de la anterior ya ubicada: se inserta detrás. */
  after?: string;
  /** ID de la posterior ya presente: se inserta delante. Sin `after` ni `before`, al final. */
  before?: string;
}

/** Un grupo contiguo a insertar: sin `position` se agrega al final. */
interface InsertOp {
  position?: number;
  items: Resolved[];
}

/**
 * Decide dónde va cada canción faltante (en orden cronológico): detrás de su anterior o delante de
 * su posterior si se conocen, si no al final. Las canciones ajenas no se mueven ni se borran.
 */
function planInsertions(
  present: readonly (string | null)[],
  missing: readonly Resolved[],
): InsertOp[] {
  const current: (string | null)[] = [...present];
  const ops: InsertOp[] = [];
  let last: { op: InsertOp; next: number } | undefined;
  for (const entry of missing) {
    const afterAt = entry.after === undefined ? -1 : current.indexOf(entry.after);
    const beforeAt = entry.before === undefined ? -1 : current.indexOf(entry.before);
    const position = afterAt !== -1 ? afterAt + 1 : beforeAt !== -1 ? beforeAt : current.length;
    const append = position === current.length;
    current.splice(position, 0, entry.trackId);
    if (last && !append && last.op.position !== undefined && position === last.next) {
      last.op.items.push(entry);
      last.next += 1;
    } else if (last && append && last.op.position === undefined) {
      last.op.items.push(entry);
    } else {
      const op: InsertOp = append ? { items: [entry] } : { position, items: [entry] };
      ops.push(op);
      last = { op, next: position + 1 };
    }
  }
  return ops;
}

const entryOf = (
  item: PlaylistItem,
  syncedAt: string,
  origin: SyncedEntry['origin'],
): SyncedEntry => ({
  date: item.date,
  ...(item.extraId !== undefined && { extraId: item.extraId }),
  syncedAt,
  origin,
});

/**
 * Concilia la playlist anual con las ediciones elegibles.
 *
 * Solo se resuelven y se agregan las ediciones sin registro; lo registrado no se vuelve a resolver
 * en cada ejecución (salvo una muestra acotada para detectar deriva) ni se vuelve a agregar. Antes
 * de escribir se lee la playlist real: una canción que ya está se adopta, así una caída o una
 * escritura ambigua anterior nunca duplica. Nada se quita ni se reordena.
 */
async function reconcileYear(
  { state, playlists, resolveEdition, now }: SyncDependencies,
  year: number,
  yearItems: readonly PlaylistItem[],
  lastEligible: IsoDate,
  dryRun: boolean,
  limitMs: number,
  budget: { remaining: number },
  unlinked: string[],
): Promise<YearSyncReport> {
  assertEligible(yearItems, lastEligible, now().getTime());
  const guard = createWriteGuard(year, now, limitMs);
  const report: YearSyncReport = {
    year,
    playlistId: null,
    wouldCreatePlaylist: false,
    added: [],
    adopted: [],
    shared: [],
    unresolved: [],
    deferred: [],
    appendedOutOfOrder: [],
    drift: [],
    playlistItems: 0,
  };

  const synced = new Set((await state.listSynced(year)).map(syncedKey));
  const pending = yearItems.filter((item) => !synced.has(item.key));
  const registered = yearItems.filter((item) => synced.has(item.key));

  let record = await state.getPlaylist(year);
  if (!record) {
    if (dryRun) {
      report.wouldCreatePlaylist = true;
      report.added = pending.map((item) => item.key);
      return report;
    }
    // Reutilizar antes de crear: una caída tras crear, antes de guardar el ID, no duplica la playlist.
    const ref =
      (await playlists.findOwnedByName(playlistName(year))) ??
      (await playlists.create(
        { name: playlistName(year), description: playlistDescription(year), isPublic: true },
        guard,
      ));
    const created = { year, playlistId: ref.id, url: ref.url, createdAt: now().toISOString() };
    record =
      (await state.savePlaylist(created)) === 'created' ? created : await state.getPlaylist(year);
    if (!record) throw new Error(`Playlist record for ${year} could not be read`);
  }
  report.playlistId = record.playlistId;

  // 1. Resolver lo pendiente, en orden cronológico. Una falla técnica corta el año sin escribir.
  const resolver = createYearResolver(resolveEdition, budget, now, limitMs);
  const available: Resolved[] = [];
  for (const item of pending) {
    const resolution = await resolver.resolve(item);
    if (resolution.kind === 'deferred') report.deferred.push(item.key);
    else if (resolution.kind === 'unlinked') unlinked.push(item.key);
    else if (resolution.kind === 'unavailable' || resolution.kind === 'ambiguous') {
      report.unresolved.push({ key: item.key, verdict: resolution.kind });
    } else if (resolution.kind === 'error') {
      report.interrupted = { stage: 'pending', verdict: resolution.error };
      return report;
    } else available.push({ item, trackId: resolution.trackId });
  }

  // 2. La playlist real decide: lo que ya está se adopta y un ID repetido va una sola vez.
  const present = await playlists.listItems(record.playlistId);
  report.playlistItems = present.length;
  const presentSet = new Set(present.filter((id): id is string => id !== null));
  const located: Resolved[] = [];
  let missing: Resolved[] = [];
  let shared: Resolved[] = [];
  const queued = new Set<string>();
  for (const entry of available) {
    if (presentSet.has(entry.trackId)) located.push(entry);
    else if (queued.has(entry.trackId)) shared.push(entry);
    else {
      queued.add(entry.trackId);
      missing.push(entry);
    }
  }

  // 3. Orden cronológico con lo que se sabe sin IDs guardados: detrás de la anterior más cercana si
  // su lugar se conoce (adoptada ahora o recién ubicada); si no, delante de la posterior más
  // cercana, que si es una ya registrada se resuelve (una por edición). Sin posterior, al final.
  const placed: Resolved[] = [];
  /** Tardías sin tope para resolver su vecina: van en otra ejecución, nunca al final. */
  const postponed = new Set<string>();
  for (const entry of missing) {
    const order = entry.item.order;
    const known = [...located, ...placed].filter(({ item }) => item.order < order);
    const anchor = known.sort((a, b) => (a.item.order < b.item.order ? 1 : -1))[0];
    const registeredBefore = registered.filter((item) => item.order < order).at(-1);
    placed.push(entry);
    if (anchor && !(registeredBefore && registeredBefore.order > anchor.item.order)) {
      entry.after = anchor.trackId;
      continue;
    }
    const nearestLocated = located.find(({ item }) => item.order > order);
    const nearestRegistered = registered.find((item) => item.order > order);
    if (
      nearestLocated &&
      !(nearestRegistered && nearestRegistered.order < nearestLocated.item.order)
    ) {
      entry.before = nearestLocated.trackId;
      continue;
    }
    if (!nearestRegistered) continue;
    const neighbor = await resolver.resolve(nearestRegistered);
    if (neighbor.kind === 'error') {
      report.interrupted = { stage: 'pending', verdict: neighbor.error };
      return report;
    }
    if (neighbor.kind === 'available' && presentSet.has(neighbor.trackId)) {
      entry.before = neighbor.trackId;
      continue;
    }
    if (neighbor.kind === 'deferred') {
      placed.pop();
      postponed.add(entry.trackId);
      continue;
    }
    report.appendedOutOfOrder.push(entry.item.key);
    if (!report.drift.some((d) => d.key === nearestRegistered.key)) {
      report.drift.push({
        key: nearestRegistered.key,
        verdict: neighbor.kind === 'available' ? 'not-in-playlist' : neighbor.kind,
      });
    }
  }
  // Lo aplazado (y lo que comparte su canción) queda pendiente, sin escribir ni registrar.
  const later = [...missing, ...shared].filter(({ trackId }) => postponed.has(trackId));
  report.deferred.push(...later.map(({ item }) => item.key));
  missing = missing.filter(({ trackId }) => !postponed.has(trackId));
  shared = shared.filter(({ trackId }) => !postponed.has(trackId));
  report.adopted = located.map(({ item }) => item.key);
  report.shared = shared.map(({ item }) => item.key);
  report.added = missing.map(({ item }) => item.key);

  // 4. Escribir y registrar cada bloque confirmado. Una escritura ambigua corta el año: lo no
  // registrado se vuelve a resolver y se adopta en la próxima ejecución, nunca se reenvía a ciegas.
  if (!dryRun) {
    const syncedAt = now().toISOString();
    if (located.length > 0) {
      await state.markSynced(
        year,
        located.map(({ item }) => entryOf(item, syncedAt, 'adopted')),
      );
    }
    for (const op of planInsertions(present, missing)) {
      const trackIds = op.items.map(({ trackId }) => trackId);
      // El guard corta antes de cada bloque y de cada reintento si falta margen.
      await playlists.addTracks(record.playlistId, trackIds, op.position, guard);
      const written = new Set(trackIds);
      await state.markSynced(year, [
        ...op.items.map(({ item }) => entryOf(item, syncedAt, 'added')),
        ...shared
          .filter(({ trackId }) => written.has(trackId))
          .map(({ item }) => entryOf(item, syncedAt, 'adopted')),
      ]);
    }
  }

  // 5. Deriva: una muestra rotativa de lo ya registrado se vuelve a resolver y se compara con la
  // playlist. Solo se informa; nunca se quita ni se vuelve a agregar nada.
  const inPlaylist = new Set([...presentSet, ...missing.map(({ trackId }) => trackId)]);
  const unchecked = registered.filter((item) => !resolver.resolved(item.key));
  const checks = Math.min(DRIFT_CHECKS_PER_RUN, unchecked.length);
  const start =
    unchecked.length === 0
      ? 0
      : (Math.floor(now().getTime() / DAY_MS) * DRIFT_CHECKS_PER_RUN) % unchecked.length;
  for (let index = 0; index < checks; index += 1) {
    const item = unchecked[(start + index) % unchecked.length] as PlaylistItem;
    const resolution = await resolver.resolve(item);
    if (resolution.kind === 'deferred') break;
    if (resolution.kind === 'error') {
      report.interrupted = { stage: 'drift', verdict: resolution.error };
      break;
    }
    if (resolution.kind !== 'available') {
      report.drift.push({ key: item.key, verdict: resolution.kind });
    } else if (!inPlaylist.has(resolution.trackId)) {
      report.drift.push({ key: item.key, verdict: 'not-in-playlist' });
    }
  }
  return report;
}

const hasNews = (report: YearSyncReport) =>
  report.wouldCreatePlaylist ||
  report.interrupted !== undefined ||
  [
    report.added,
    report.adopted,
    report.shared,
    report.unresolved,
    report.deferred,
    report.appendedOutOfOrder,
    report.drift,
  ].some((list) => list.length > 0);

/**
 * Sincroniza las playlists anuales con las ediciones de días que ya terminaron en todas las
 * zonas. Idempotente y recuperable (ver `reconcileYear`); independiente de la preparación del
 * catálogo. Un candado con vencimiento por año evita escrituras simultáneas: si otra ejecución
 * lo tiene, ese año se omite y se informa. En dry-run no escribe nada ni toma el candado.
 *
 * Presupuesto: ningún POST empieza (ni se reintenta tras esperar) con menos de `LEASE_SAFETY_MS`
 * hasta el menor entre el candado y `deadlineMs`. Una escritura ambigua corta el año y conserva el
 * candado hasta su vencimiento; la siguiente ejecución relee la playlist real, resuelve lo
 * pendiente y adopta lo que ya esté.
 */
export async function syncPlaylists(
  dependencies: SyncDependencies,
  {
    dryRun = false,
    deadlineMs = Infinity,
    maxResolutions = MAX_RESOLUTIONS_PER_RUN,
  }: SyncOptions = {},
): Promise<SyncReport> {
  const { tracks, extras, state, now } = dependencies;
  const startedAt = now();
  const lastEligible = lastEligibleDate(startedAt);
  const [catalog, extraCatalog] = await Promise.all([
    readAllTracks(tracks),
    extras ? extras.listForPlaylist() : Promise.resolve([]),
  ]);

  const eligible = catalog
    .filter((track) => track.date >= PUBLICATION_START_DATE && track.date <= lastEligible)
    .sort((a, b) => a.date.localeCompare(b.date));
  const skippedIncomplete = eligible.filter(isIncomplete).map((track) => track.date);
  // Extraordinarias: mismo corte por fecha y, además, su instante de publicación ya cumplido.
  const candidates = [
    ...eligible.filter((track) => !isIncomplete(track)).map(ordinaryItem),
    ...extraCatalog
      .filter((extra) => isExtraEligibleForPlaylist(extra, startedAt))
      .map((extra) => extraItem(extra, Date.parse(extra.publishAt))),
  ].sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
  const skippedUnlinked = candidates.filter((item) => !isLinked(item)).map((item) => item.key);

  const byYear = new Map<number, PlaylistItem[]>();
  for (const item of candidates.filter(isLinked)) {
    const year = playlistYear(item.date);
    byYear.set(year, [...(byYear.get(year) ?? []), item]);
  }

  const budget = { remaining: maxResolutions };
  const years: YearSyncReport[] = [];
  const skippedLocked: number[] = [];
  for (const [year, yearItems] of byYear) {
    let report: YearSyncReport;
    if (dryRun) {
      report = await reconcileYear(
        dependencies,
        year,
        yearItems,
        lastEligible,
        true,
        deadlineMs,
        budget,
        skippedUnlinked,
      );
    } else {
      const owner = randomUUID();
      const acquiredAt = now().getTime();
      if (!(await state.acquireLock(year, owner, acquiredAt, LOCK_TTL_MS))) {
        skippedLocked.push(year);
        continue;
      }
      // Si Spotify pudo aplicar una escritura sin avisar, el candado no se libera: vence solo.
      let keepLock = false;
      try {
        report = await reconcileYear(
          dependencies,
          year,
          yearItems,
          lastEligible,
          false,
          Math.min(acquiredAt + LOCK_TTL_MS, deadlineMs),
          budget,
          skippedUnlinked,
        );
      } catch (error) {
        keepLock = error instanceof AmbiguousSpotifyWriteError;
        throw error;
      } finally {
        if (!keepLock) await state.releaseLock(year, owner);
      }
    }
    if (hasNews(report)) years.push(report);
  }

  return { lastEligible, dryRun, years, skippedIncomplete, skippedUnlinked, skippedLocked };
}

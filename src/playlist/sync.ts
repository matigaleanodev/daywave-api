import { randomUUID } from 'node:crypto';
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
  lastEligibleDate,
  playlistDescription,
  playlistName,
  playlistYear,
} from './eligibility.ts';
import {
  syncedKey,
  type PlaylistStateRepository,
  type SyncedEntry,
  type SyncedLeftover,
  type SyncedOrigin,
} from './state.ts';

export interface SyncDependencies {
  /** Solo lectura. */
  tracks: Pick<TrackRepository, 'list'>;
  /** Solo lectura. Sin fuente, la sincronización solo considera las ediciones ordinarias. */
  extras?: ExtraPlaylistSource;
  state: PlaylistStateRepository;
  playlists: SpotifyPlaylistClient;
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
}

export interface YearSyncReport {
  year: number;
  playlistId: string | null;
  /** Dry-run sin playlist registrada: se crearía (o reutilizaría) al sincronizar. */
  wouldCreatePlaylist: boolean;
  /**
   * Ediciones agregadas (o que se agregarían en dry-run) a la playlist. Cada clave es la fecha de
   * una ordinaria o `fecha#id` de una extraordinaria, en el orden de la playlist.
   */
  added: string[];
  /** Ediciones cuya canción ya estaba en la playlist pero no estaba registrada (escritura previa). */
  adopted: string[];
  /** Canciones de la playlist que no son del catálogo elegible: nunca se tocan, solo se cuentan. */
  external: number;
  /** Ediciones (fecha o `fecha#id`) con un enlace nuevo y un ID anterior pendiente de revisión. */
  relinked: string[];
  /** IDs anteriores que siguen en la playlist porque no es seguro quitarlos: revisión manual. */
  keptPrevious: KeptPrevious[];
}

export type KeptReason = 'unknown-origin' | 'adopted' | 'duplicated' | 'unverified-occurrence';

export interface KeptPrevious {
  date: IsoDate;
  /** Solo si el ID anterior es de una extraordinaria de esa fecha. */
  extraId?: string;
  reason: KeptReason;
}

export interface SyncReport {
  /** Última fecha elegible según el reloj: nada posterior se toca. */
  lastEligible: IsoDate;
  dryRun: boolean;
  years: YearSyncReport[];
  /** Elegibles pero incompletas (fecha, o `fecha#id` sin enlace): no se agregan hasta corregirlas. */
  skippedIncomplete: string[];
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

/**
 * Una edición de la playlist: la ordinaria de una fecha o una extraordinaria (`fecha#id`). La
 * sincronización solo necesita su clave, su lugar cronológico y el enlace de Spotify.
 */
interface PlaylistItem {
  /** Fecha (ordinaria) o `fecha#id` (extraordinaria): clave del estado y de los reportes. */
  key: string;
  date: IsoDate;
  extraId?: string;
  /** Instante de publicación de la extraordinaria (epoch ms). */
  publishAtMs?: number;
  /**
   * Orden cronológico comparable como texto: la ordinaria de una fecha va primero y después sus
   * extraordinarias, por instante de publicación y, a igual instante, por identificador.
   */
  order: string;
  spotifyTrackId: string;
}

const ordinaryItem = (track: DailyTrack): PlaylistItem => ({
  key: track.date,
  date: track.date,
  order: `${track.date}|0`,
  spotifyTrackId: track.spotifyTrackId,
});

function extraItem(extra: PlaylistExtra, publishAtMs: number): PlaylistItem {
  return {
    key: extraKey(extra.date, extra.id),
    date: extra.date,
    extraId: extra.id,
    publishAtMs,
    order: `${extra.date}|1|${new Date(publishAtMs).toISOString()}|${extra.id}`,
    spotifyTrackId: extra.spotifyTrackId,
  };
}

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

/** Un grupo de IDs contiguos a insertar: sin `position` se agrega al final. */
interface InsertOp {
  position?: number;
  trackIds: string[];
}

/**
 * Decide dónde va cada canción faltante para conservar el orden cronológico (ver
 * `PlaylistItem.order`): detrás de la última canción conocida anterior; si no hay, delante de la primera posterior; si no hay ninguna
 * conocida, al final. Las canciones ajenas del catálogo no se mueven ni se borran.
 */
function planInsertions(
  present: readonly (string | null)[],
  missing: readonly PlaylistItem[],
  orderOf: ReadonlyMap<string, string>,
): InsertOp[] {
  const current: (string | null)[] = [...present];
  const ops: InsertOp[] = [];
  let last: { op: InsertOp; next: number } | undefined;
  for (const track of missing) {
    let position = -1;
    let firstLater = -1;
    current.forEach((id, index) => {
      const order = id === null ? undefined : orderOf.get(id);
      if (order === undefined) return;
      if (order < track.order) position = index + 1;
      else if (firstLater === -1) firstLater = index;
    });
    if (position === -1) position = firstLater === -1 ? current.length : firstLater;
    const append = position === current.length;
    current.splice(position, 0, track.spotifyTrackId);
    if (last && !append && last.op.position !== undefined && position === last.next) {
      last.op.trackIds.push(track.spotifyTrackId);
      last.next += 1;
    } else if (last && append && last.op.position === undefined) {
      last.op.trackIds.push(track.spotifyTrackId);
    } else {
      const op: InsertOp = append
        ? { trackIds: [track.spotifyTrackId] }
        : { position, trackIds: [track.spotifyTrackId] };
      ops.push(op);
      last = { op, next: position + 1 };
    }
  }
  return ops;
}

interface RelinkPlan {
  relinked: string[];
  kept: KeptPrevious[];
  /** Lo que queda pendiente por edición (clave): se guarda para seguir informándolo. */
  leftovers: Map<string, SyncedLeftover[]>;
}

/**
 * Un snapshot referencia una revisión de la playlist y una posición solo vale en esa revisión.
 * El registro por fecha guarda el URI, pero no permite identificar la incorporación original.
 * Los enlaces anteriores que sigan presentes quedan para revisión manual.
 */
function planRelinks(
  yearItems: readonly PlaylistItem[],
  synced: ReadonlyMap<string, SyncedEntry>,
  present: readonly (string | null)[],
  linked: ReadonlySet<string>,
): RelinkPlan {
  const occurrences = countOccurrences(present);
  // Enlaces vigentes de cualquier fecha del catálogo, también de las incompletas o futuras.
  const current = new Set([...linked, ...yearItems.map((item) => item.spotifyTrackId)]);
  const plan: RelinkPlan = {
    relinked: [],
    kept: [],
    leftovers: new Map(),
  };

  for (const track of yearItems) {
    const entry = synced.get(track.key);
    if (!entry) continue;
    const candidates: SyncedLeftover[] = [];
    const seen = new Set<string>([track.spotifyTrackId]);
    const consider = (candidate: SyncedLeftover) => {
      if (seen.has(candidate.spotifyTrackId)) return;
      seen.add(candidate.spotifyTrackId);
      candidates.push(candidate);
    };
    consider({
      spotifyTrackId: entry.spotifyTrackId,
      ...(entry.origin && { origin: entry.origin }),
    });
    for (const leftover of entry.leftovers ?? []) consider(leftover);

    for (const candidate of candidates) {
      const count = occurrences.get(candidate.spotifyTrackId) ?? 0;
      // Ya no está, o pasó a ser el enlace vigente de otra fecha: no hay nada que quitar.
      if (count === 0 || current.has(candidate.spotifyTrackId)) continue;
      const reason: KeptReason =
        candidate.origin === undefined
          ? 'unknown-origin'
          : candidate.origin === 'adopted'
            ? 'adopted'
            : count > 1
              ? 'duplicated'
              : 'unverified-occurrence';
      plan.kept.push({
        date: track.date,
        ...(track.extraId !== undefined && { extraId: track.extraId }),
        reason,
      });
      plan.leftovers.set(track.key, [...(plan.leftovers.get(track.key) ?? []), candidate]);
      if (candidate.spotifyTrackId === entry.spotifyTrackId) plan.relinked.push(track.key);
    }
  }
  return plan;
}

function countOccurrences(present: readonly (string | null)[]): Map<string, number> {
  const occurrences = new Map<string, number>();
  for (const id of present) {
    if (id !== null) occurrences.set(id, (occurrences.get(id) ?? 0) + 1);
  }
  return occurrences;
}

function sameLeftovers(a: readonly SyncedLeftover[], b: readonly SyncedLeftover[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (item, index) =>
        item.spotifyTrackId === b[index]?.spotifyTrackId && item.origin === b[index]?.origin,
    )
  );
}

/**
 * Concilia la playlist anual con el catálogo elegible y completo.
 *
 * La fuente de verdad es la playlist real en Spotify, no `synced`: se lee en cada ejecución, de
 * modo que una canción borrada a mano, una escritura parcial o un cambio externo se detectan y
 * se recuperan sin duplicar. Solo se agregan canciones elegibles y completas, en orden
 * cronológico; lo que otra persona haya puesto en la playlist nunca se borra ni se reordena.
 */
async function reconcileYear(
  { state, playlists, now }: SyncDependencies,
  year: number,
  yearTracks: readonly PlaylistItem[],
  lastEligible: IsoDate,
  dryRun: boolean,
  limitMs: number,
  linked: ReadonlySet<string>,
): Promise<YearSyncReport | null> {
  assertEligible(yearTracks, lastEligible, now().getTime());
  const guard = createWriteGuard(year, now, limitMs);
  const report: YearSyncReport = {
    year,
    playlistId: null,
    wouldCreatePlaylist: false,
    added: [],
    adopted: [],
    external: 0,
    relinked: [],
    keptPrevious: [],
  };

  let record = await state.getPlaylist(year);
  if (!record) {
    if (dryRun) {
      report.wouldCreatePlaylist = true;
      report.added = yearTracks.map((track) => track.key);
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

  const present = await playlists.listItems(record.playlistId);
  const presentSet = new Set(present.filter((id): id is string => id !== null));
  // Con un ID repetido en el catálogo vale el primer lugar cronológico.
  const orderOf = new Map<string, string>();
  for (const track of yearTracks) {
    if (!orderOf.has(track.spotifyTrackId)) orderOf.set(track.spotifyTrackId, track.order);
  }
  report.external = present.filter((id) => id === null || !orderOf.has(id)).length;

  const synced = new Map((await state.listSynced(year)).map((entry) => [syncedKey(entry), entry]));
  const queued = new Set<string>();
  const missing: PlaylistItem[] = [];
  for (const track of yearTracks) {
    if (presentSet.has(track.spotifyTrackId)) {
      if (!synced.has(track.key)) report.adopted.push(track.key);
    } else if (!queued.has(track.spotifyTrackId)) {
      queued.add(track.spotifyTrackId);
      missing.push(track);
      report.added.push(track.key);
    }
  }

  const relink = planRelinks(yearTracks, synced, present, linked);
  report.relinked = relink.relinked;
  report.keptPrevious = relink.kept;
  if (dryRun) return report;

  for (const op of planInsertions(present, missing, orderOf)) {
    // El guard corta antes de cada bloque y de cada reintento si falta margen.
    await playlists.addTracks(record.playlistId, op.trackIds, op.position, guard);
  }
  const syncedAt = now().toISOString();
  const entries: SyncedEntry[] = [];
  for (const track of yearTracks) {
    const previous = synced.get(track.key);
    const id = track.spotifyTrackId;
    // `added` solo con una escritura propia confirmada en esta ejecución.
    const origin: SyncedOrigin | undefined = queued.has(id)
      ? 'added'
      : previous?.spotifyTrackId === id
        ? previous.origin
        : 'adopted';
    const leftovers = relink.leftovers.get(track.key) ?? [];
    const changed =
      previous?.spotifyTrackId !== id ||
      queued.has(id) ||
      !sameLeftovers(previous.leftovers ?? [], leftovers);
    if (!changed) continue;
    entries.push({
      date: track.date,
      ...(track.extraId !== undefined && { extraId: track.extraId }),
      spotifyTrackId: id,
      syncedAt,
      ...(origin && { origin }),
      ...(leftovers.length > 0 && { leftovers }),
    });
  }
  if (entries.length > 0) await state.markSynced(year, entries);
  return report;
}

/**
 * Sincroniza las playlists anuales con las canciones de días que ya terminaron en todas las
 * zonas. Idempotente y recuperable (ver `reconcileYear`); independiente de la preparación del
 * catálogo. Un candado con vencimiento por año evita escrituras simultáneas: si otra ejecución
 * lo tiene, ese año se omite y se informa. En dry-run no escribe nada ni toma el candado.
 *
 * Presupuesto: ningún POST empieza (ni se reintenta tras esperar) con menos de `LEASE_SAFETY_MS`
 * hasta el menor entre el candado y `deadlineMs`. Una escritura ambigua corta el año y conserva el
 * candado hasta su vencimiento; la siguiente ejecución relee la playlist real y adopta.
 */
export async function syncPlaylists(
  dependencies: SyncDependencies,
  { dryRun = false, deadlineMs = Infinity }: SyncOptions = {},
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
  const skippedIncomplete = eligible
    .filter((track) => findIncompleteFields(track).length > 0)
    .map((track) => track.date);
  const ready = eligible
    .filter((track) => findIncompleteFields(track).length === 0)
    .map(ordinaryItem);

  // Extraordinarias: mismo corte por fecha y, además, su instante de publicación ya cumplido.
  // Un instante ilegible nunca se considera cumplido.
  const publishedExtras = extraCatalog
    .map((extra) => extraItem(extra, Date.parse(extra.publishAt)))
    .filter(
      (item) =>
        item.date >= PUBLICATION_START_DATE &&
        item.date <= lastEligible &&
        (item.publishAtMs ?? NaN) <= startedAt.getTime(),
    );
  for (const item of publishedExtras) {
    if (!item.spotifyTrackId) skippedIncomplete.push(item.key);
  }
  const items = [...ready, ...publishedExtras.filter((item) => item.spotifyTrackId)].sort((a, b) =>
    a.order < b.order ? -1 : a.order > b.order ? 1 : 0,
  );

  const linked = new Set(
    [...catalog, ...extraCatalog].map((track) => track.spotifyTrackId).filter(Boolean),
  );
  const byYear = new Map<number, PlaylistItem[]>();
  for (const item of items) {
    const year = playlistYear(item.date);
    byYear.set(year, [...(byYear.get(year) ?? []), item]);
  }

  const years: YearSyncReport[] = [];
  const skippedLocked: number[] = [];
  for (const [year, yearTracks] of byYear) {
    let report: YearSyncReport | null;
    if (dryRun) {
      report = await reconcileYear(
        dependencies,
        year,
        yearTracks,
        lastEligible,
        true,
        Infinity,
        linked,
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
          yearTracks,
          lastEligible,
          false,
          Math.min(acquiredAt + LOCK_TTL_MS, deadlineMs),
          linked,
        );
      } catch (error) {
        keepLock = error instanceof AmbiguousSpotifyWriteError;
        throw error;
      } finally {
        if (!keepLock) await state.releaseLock(year, owner);
      }
    }
    if (
      report &&
      (report.added.length > 0 ||
        report.adopted.length > 0 ||
        report.relinked.length > 0 ||
        report.keptPrevious.length > 0)
    ) {
      years.push(report);
    }
  }

  return { lastEligible, dryRun, years, skippedIncomplete, skippedLocked };
}

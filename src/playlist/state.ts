import type { IsoDate } from '../shared/dates.ts';
import { extraKey } from './extras.ts';

export interface PlaylistRecord {
  year: number;
  playlistId: string;
  url: string;
  createdAt: string;
}

/**
 * Cómo llegó a la playlist el ID registrado: `added` si lo agregó Daywave en una escritura
 * confirmada; `adopted` si ya estaba cuando se registró (pudo ponerlo una persona o una escritura
 * de Daywave sin confirmar). Ausente en los registros anteriores a este campo: origen desconocido.
 */
export type SyncedOrigin = 'added' | 'adopted';

/** Un ID anterior de la fecha que sigue en la playlist y no se quitó solo (ver `syncPlaylists`). */
export interface SyncedLeftover {
  spotifyTrackId: string;
  origin?: SyncedOrigin;
}

export interface SyncedEntry {
  date: IsoDate;
  /** Solo en extraordinarias: la entrada es de la edición `fecha#id`, no de la ordinaria. */
  extraId?: string;
  spotifyTrackId: string;
  syncedAt: string;
  origin?: SyncedOrigin;
  /** IDs anteriores pendientes de revisión manual; ausente si no hay ninguno. */
  leftovers?: SyncedLeftover[];
}

/**
 * Estado local de la sincronización: qué playlist anual existe y qué fechas ya se resolvieron.
 * Es una caché de decisiones, no la fuente de verdad del contenido: la playlist real se lee
 * de Spotify antes de agregar, así una caída entre escribir y registrar no duplica nada.
 */
/** Clave de la entrada: la fecha para la ordinaria, `fecha#id` para una extraordinaria. */
export const syncedKey = (entry: Pick<SyncedEntry, 'date' | 'extraId'>): string =>
  entry.extraId === undefined ? entry.date : extraKey(entry.date, entry.extraId);

export interface PlaylistStateRepository {
  getPlaylist(year: number): Promise<PlaylistRecord | null>;
  /** Escritura condicional: la primera playlist registrada para el año es la que vale. */
  savePlaylist(record: PlaylistRecord): Promise<'created' | 'already-exists'>;
  listSynced(year: number): Promise<SyncedEntry[]>;
  /** Idempotente: registrar dos veces la misma clave (ver `syncedKey`) deja el mismo resultado. */
  markSynced(year: number, entries: readonly SyncedEntry[]): Promise<void>;
  /**
   * Candado con vencimiento por playlist anual: evita que dos ejecuciones escriban a la vez.
   * Devuelve false si otro dueño lo tiene vigente. Si la ejecución muere, vence solo.
   */
  acquireLock(year: number, owner: string, nowMs: number, ttlMs: number): Promise<boolean>;
  /** Solo libera si el candado sigue siendo del mismo dueño. */
  releaseLock(year: number, owner: string): Promise<void>;
}

export class InMemoryPlaylistState implements PlaylistStateRepository {
  readonly #playlists = new Map<number, PlaylistRecord>();
  readonly #synced = new Map<number, Map<string, SyncedEntry>>();
  readonly #locks = new Map<number, { owner: string; expiresAtMs: number }>();

  getPlaylist(year: number): Promise<PlaylistRecord | null> {
    return Promise.resolve(this.#playlists.get(year) ?? null);
  }

  savePlaylist(record: PlaylistRecord): Promise<'created' | 'already-exists'> {
    if (this.#playlists.has(record.year)) return Promise.resolve('already-exists');
    this.#playlists.set(record.year, record);
    return Promise.resolve('created');
  }

  listSynced(year: number): Promise<SyncedEntry[]> {
    return Promise.resolve([...(this.#synced.get(year)?.values() ?? [])]);
  }

  acquireLock(year: number, owner: string, nowMs: number, ttlMs: number): Promise<boolean> {
    const current = this.#locks.get(year);
    if (current && current.expiresAtMs > nowMs) return Promise.resolve(false);
    this.#locks.set(year, { owner, expiresAtMs: nowMs + ttlMs });
    return Promise.resolve(true);
  }

  releaseLock(year: number, owner: string): Promise<void> {
    if (this.#locks.get(year)?.owner === owner) this.#locks.delete(year);
    return Promise.resolve();
  }

  markSynced(year: number, entries: readonly SyncedEntry[]): Promise<void> {
    const byKey = this.#synced.get(year) ?? new Map<string, SyncedEntry>();
    for (const entry of entries) byKey.set(syncedKey(entry), entry);
    this.#synced.set(year, byKey);
    return Promise.resolve();
  }
}

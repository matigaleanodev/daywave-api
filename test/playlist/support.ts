/**
 * Fixtures sintéticos de la playlist: ediciones con grabación propia, un resolvedor simulado y una
 * playlist en memoria. Ningún dato real de Spotify: los IDs de pista son `x…x<n>` de 22 caracteres.
 */
import { vi } from 'vitest';
import type { PlaylistExtra } from '../../src/playlist/extras.ts';
import type { EditionResolution, ResolveEdition } from '../../src/playlist/resolve-edition.ts';
import {
  AmbiguousSpotifyWriteError,
  type SpotifyPlaylistClient,
} from '../../src/spotify/playlist-client.ts';
import type { DailyTrack } from '../../src/tracks/types.ts';

export const at = (iso: string) => new Date(iso);

/** Descripción editorial válida (una frase, sin años, comillas ni URLs). */
const DESCRIPTION =
  'Una canción de guitarras luminosas y base rítmica directa, pensada para arrancar el día.';

/** ID de pista sintético con formato válido (22 caracteres alfanuméricos). */
export const trackId = (n: number) => `${'x'.repeat(22)}${n}`.slice(-22);
/** ID sintético de la pista de una extraordinaria (grabación `e<n>`). */
export const extraTrackId = (n: number) => trackId(900 + n);

/** Edición ordinaria publicada, con obra `w<n>` y grabación `r<n>` propias. */
export function edition(date: string, n: number, overrides: Partial<DailyTrack> = {}): DailyTrack {
  return {
    date,
    title: `Title ${n}`,
    artist: `Artist ${n}`,
    album: 'Album',
    releaseYear: 1990,
    selectionCriterion: 'manual',
    description: DESCRIPTION,
    createdAt: '2026-11-21T13:00:00.000Z',
    workId: `w${n}`,
    recordingId: `r${n}`,
    ...overrides,
  };
}

/** Ediciones del 1 al `to` de enero de 2027 (grabaciones `r<día>`). */
export const days = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) =>
    edition(`2027-01-${String(from + index).padStart(2, '0')}`, from + index),
  );

/** Extraordinaria con grabación propia `e<n>`. */
export const extra = (
  date: string,
  id: string,
  publishAt: string,
  n: number,
  overrides: Partial<PlaylistExtra> = {},
): PlaylistExtra => ({ date, id, publishAt, workId: `we${n}`, recordingId: `e${n}`, ...overrides });

/**
 * Resolvedor simulado: `r<n>` resuelve a `trackId(n)` y `e<n>` a `extraTrackId(n)`, salvo lo que
 * se fije por grabación con `set`. Registra qué claves se resolvieron.
 */
export function fakeResolver(initial: Record<string, EditionResolution> = {}) {
  const overrides = new Map(Object.entries(initial));
  const calls: string[] = [];
  const resolveEdition = vi.fn<ResolveEdition>((item) => {
    calls.push(item.key);
    const fixed = overrides.get(item.recordingId);
    if (fixed) return Promise.resolve(fixed);
    const n = Number(item.recordingId.slice(1));
    return Promise.resolve({
      kind: 'available',
      trackId: item.recordingId.startsWith('e') ? extraTrackId(n) : trackId(n),
    });
  });
  return {
    resolveEdition,
    calls,
    set: (recordingId: string, resolution: EditionResolution) =>
      overrides.set(recordingId, resolution),
  };
}

/**
 * Cliente sintético: nunca llama a Spotify. `failOn` simula un fallo en el n-ésimo POST; si el
 * error es ambiguo, la escritura se aplica igual y se pierde la respuesta.
 */
export function fakePlaylists(initial: Record<string, (string | null)[]> = {}) {
  const lists = new Map<string, (string | null)[]>(Object.entries(initial));
  const failures: { onCall: number; error: Error }[] = [];
  let posts = 0;
  const apply = (id: string, ids: readonly string[], position?: number) => {
    const list = [...(lists.get(id) ?? [])];
    list.splice(position ?? list.length, 0, ...ids);
    lists.set(id, list);
  };
  const client = {
    findOwnedByName: vi.fn((name: string) =>
      Promise.resolve(
        lists.has(`id-${name}`)
          ? { id: `id-${name}`, url: `https://open.spotify.com/playlist/id-${name}` }
          : null,
      ),
    ),
    create: vi.fn(({ name }: { name: string }, guard?: (startsInMs: number) => void) => {
      guard?.(0);
      lists.set(`id-${name}`, []);
      return Promise.resolve({
        id: `id-${name}`,
        url: `https://open.spotify.com/playlist/id-${name}`,
      });
    }),
    listItems: vi.fn((id: string) => Promise.resolve([...(lists.get(id) ?? [])])),
    addTracks: vi.fn(
      (id: string, ids: readonly string[], position?: number, guard?: (n: number) => void) => {
        guard?.(0);
        posts += 1;
        const failure = failures.find((item) => item.onCall === posts);
        if (failure?.error instanceof AmbiguousSpotifyWriteError) apply(id, ids, position);
        if (failure) return Promise.reject(failure.error);
        apply(id, ids, position);
        return Promise.resolve();
      },
    ),
    removeTracks: vi.fn(() => Promise.reject(new Error('the sync never removes tracks'))),
  };
  return {
    client: client as unknown as SpotifyPlaylistClient,
    lists,
    spies: client,
    failOn: (onCall: number, error: Error) => failures.push({ onCall, error }),
  };
}

/** Texto que no puede aparecer en nada guardado: ningún ID ni URL de pista. */
export const SPOTIFY_TRACE =
  /x{10}|open\.spotify\.com\/track|spotify:track|spotifyTrackId|leftovers/;

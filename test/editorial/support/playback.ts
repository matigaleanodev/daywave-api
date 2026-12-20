/**
 * Resolvedor de reproducción simulado y enlaces propios para las pruebas de disponibilidad y
 * contingencia. Ningún dato real de Spotify: los IDs son sintéticos y nunca deben guardarse.
 */
import { expect } from 'vitest';
import { subjectOf, type Availability } from '../../../src/editorial/availability.ts';
import type { EditorialStore, Item } from '../../../src/editorial/store.ts';
import type { Link } from '../../../src/editorial/types.ts';
import type {
  PlaybackQuery,
  PlaybackResolver,
  Resolution,
  ResolveScope,
} from '../../../src/links/playback.ts';

/** ID sintético que devuelve el resolvedor simulado (solo en memoria). */
export const trackIdOf = (n: number) => `${'x'.repeat(21)}${n}`;
export const available = (n = 1): Resolution => ({ kind: 'available', trackId: trackIdOf(n) });
export const notFound: Resolution = { kind: 'unavailable', reason: 'not-found' };
export const notPlayable: Resolution = { kind: 'unavailable', reason: 'not-playable' };
export const ambiguous: Resolution = { kind: 'ambiguous', reasons: ['title-mismatch'] };
export const failure = (
  error: 'timeout' | 'rate-limited' | 'auth' | 'outage',
  retryAfterMs?: number,
): Resolution => ({
  kind: 'error',
  error,
  ...(retryAfterMs !== undefined && { retryAfterMs }),
});

export type FakeResolver = PlaybackResolver & { calls: PlaybackQuery[] };

/**
 * Responde por título (`Tema n`) o, sin respuesta para el título, de la cola general; sin nada,
 * disponible. Cada resolución cuenta una solicitud (`requests` > 1 simula búsquedas).
 */
export function fakeResolver(
  {
    queue = [],
    byTitle = {},
    requests = 1,
  }: {
    queue?: Resolution[];
    byTitle?: Record<string, Resolution | Resolution[]>;
    requests?: number;
  } = {},
  hook?: (query: PlaybackQuery) => Promise<void> | void,
): FakeResolver {
  const calls: PlaybackQuery[] = [];
  return {
    calls,
    async resolve(query: PlaybackQuery, scope?: ResolveScope) {
      for (let i = 0; i < requests; i += 1) scope?.beforeRequest?.();
      calls.push(query);
      await hook?.(query);
      const own = byTitle[query.title];
      if (Array.isArray(own) && own.length > 0) return own.shift()!;
      if (own && !Array.isArray(own)) return own;
      return queue.shift() ?? available(calls.length);
    },
  };
}

/** Escribe un `LINK` propio (sin ningún dato del proveedor). */
export async function putLink(
  store: EditorialStore,
  recordingId: string,
  link: Partial<Link> & { availability?: unknown; [legacy: string]: unknown } = {},
) {
  const current = await store.get('LINK', `spotify#${recordingId}`);
  await store.transact([
    {
      type: 'put',
      item: {
        pk: 'LINK',
        date: `spotify#${recordingId}`,
        version: (current?.version ?? 0) + 1,
        data: { identification: 'verified', linkedAt: '2026-12-01T00:00:00.000Z', ...link },
      },
      expect: current ? (current.version ?? 0) : 'absent',
    },
  ]);
}

/** Fija la disponibilidad propia de un enlace (con su identidad vigente). */
export async function setAvailability(
  store: EditorialStore,
  recordingId: string,
  status: Availability['status'],
  extra: Partial<Availability> = {},
) {
  const item = (await store.get('LINK', `spotify#${recordingId}`))!;
  const link = item.data as Link;
  const availability: Availability = {
    ...subjectOf(recordingId, link),
    status,
    negatives: status === 'unavailable' ? 2 : 0,
    attempts: 0,
    checkedAt: '2026-12-01T00:00:00.000Z',
    ...extra,
  };
  await store.transact([
    {
      type: 'put',
      item: { ...item, version: (item.version ?? 0) + 1, data: { ...link, availability } },
      expect: item.version ?? 0,
    },
  ]);
}

/** Registra todo lo que se escribe en el store (ítems completos de cada `put`). */
export function recordWrites(store: EditorialStore & { transact: EditorialStore['transact'] }) {
  const written: Item[] = [];
  const transact = store.transact.bind(store);
  store.transact = async (writes) => {
    await transact(writes);
    for (const write of writes) if (write.type === 'put') written.push(structuredClone(write.item));
  };
  return written;
}

/** Ningún ID, URI ni URL de Spotify en lo dado. */
export function expectNoSpotify(value: unknown) {
  const text = JSON.stringify(value);
  expect(text).not.toMatch(/x{21}\d/);
  expect(text).not.toMatch(/open\.spotify\.com|spotify:track|trackId|spotifyTrackId|spotifyUrl/);
}

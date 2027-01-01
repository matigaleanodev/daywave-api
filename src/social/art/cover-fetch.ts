/**
 * Tapa del disco para el arte social: la misma que usa la tarjeta de la web. `/art/...` del sitio
 * la resuelve (MBID de la API pública y Cover Art Archive) y responde la imagen con 200; sin tapa
 * redirige a la imagen genérica, así que cualquier otra respuesta deja la funda de Daywave.
 */
import type { SocialEdition } from '../types.ts';
import type { SocialCover } from './types.ts';

/** Tapas de 500 px: suficientes para la funda (unos 450 px en el arte final). */
export const MAX_COVER_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 5_000;

export type FetchEditionCover = (edition: SocialEdition) => Promise<SocialCover | null>;

export function editionArtUrl(origin: string, key: string): string {
  const [date, id] = key.split('#');
  return id ? `${origin}/art/extras/${date}/${id}` : `${origin}/art/${date}`;
}

const isJpeg = (b: Uint8Array) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isPng = (b: Uint8Array) =>
  b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;

export function createEditionCoverFetcher({
  origin,
  fetch = globalThis.fetch,
  timeoutMs = TIMEOUT_MS,
}: {
  origin: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}): FetchEditionCover {
  return async (edition) => {
    if (edition.kind === 'prelaunch') return null;
    try {
      const response = await fetch(editionArtUrl(origin, edition.key), {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status !== 200) return null;
      const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_COVER_BYTES) return null;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_COVER_BYTES) return null;
      if (type === 'image/jpeg' && isJpeg(bytes)) return { bytes, contentType: 'image/jpeg' };
      if (type === 'image/png' && isPng(bytes)) return { bytes, contentType: 'image/png' };
      return null;
    } catch {
      return null;
    }
  };
}

import { createHash, randomBytes } from 'node:crypto';
import { coreTitle, normalizeArtist } from '../shared/text.ts';

export type IdPrefix = 'wrk' | 'art' | 'rec';
export type IdFactory = (prefix: IdPrefix) => string;

export const randomId: IdFactory = (prefix) => `${prefix}_${randomBytes(9).toString('base64url')}`;

const MAX_KEY_BYTES = 256;

/** Clave acotada por bytes: un título larguísimo se resume con un hash. */
function bounded(key: string): string {
  return Buffer.byteLength(key, 'utf8') <= MAX_KEY_BYTES
    ? key
    : `hash#${createHash('sha256').update(key).digest('hex')}`;
}

/** Un nombre que normaliza a vacío (solo símbolos) se compara tal cual. */
const orRaw = (normalized: string, raw: string) => normalized || raw.trim().toLowerCase();

export const titleKeyOf = (title: string) => orRaw(coreTitle(title), title);
export const artistNameOf = (name: string) => orRaw(normalizeArtist(name), name);

export const xrefKeys = {
  work: (mbid: string) => `mbw#${mbid}`,
  recording: (mbid: string) => `mbr#${mbid}`,
  artist: (mbid: string) => `mba#${mbid}`,
  isrc: (isrc: string) => `isrc#${isrc}`,
  title: (artistId: string, title: string) => bounded(`title#${artistId}#${titleKeyOf(title)}`),
  artistName: (name: string) => bounded(`name#${artistNameOf(name)}`),
};

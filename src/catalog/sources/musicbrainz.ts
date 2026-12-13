import type { RecordingCandidate, ReleaseCandidate } from '../album-year.ts';
import type { ArtistRelation } from '../types.ts';
import { mapResult, type SourceHttp, type SourceResult } from './http.ts';

export const MUSICBRAINZ_URL = 'https://musicbrainz.org/ws/2';
const PAGE = 100;
const MAX_PAGES = 10;

export interface MbArtist {
  mbid: string;
  name: string;
  aliases: string[];
  score: number;
  disambiguation: string;
}

export interface MbArtistDetail {
  mbid: string;
  name: string;
  aliases: string[];
  genres: string[];
  relations: ArtistRelation[];
}

export interface MbRecordingDetail {
  mbid: string;
  title: string;
  disambiguation: string;
  durationMs?: number;
  artistMbid?: string;
  credit: string;
  isrcs: string[];
  genres: string[];
  workMbid?: string;
}

export interface MbWork {
  mbid: string;
  title: string;
  aliases: string[];
  genres: string[];
}

interface RawNamed {
  name?: string;
  count?: number;
}
interface RawCredit {
  name?: string;
  joinphrase?: string;
  artist?: { id?: string; name?: string };
}
interface RawRecording {
  id: string;
  title: string;
  disambiguation?: string;
  length?: number | null;
  isrcs?: string[];
  genres?: RawNamed[];
  tags?: RawNamed[];
  'artist-credit'?: RawCredit[];
  relations?: { type?: string; work?: { id?: string } }[];
  releases?: {
    status?: string;
    date?: string;
    'artist-credit'?: RawCredit[];
    'release-group'?: {
      id?: string;
      title?: string;
      'primary-type'?: string;
      'secondary-types'?: string[];
    };
  }[];
}

/** Géneros y etiquetas con votos positivos (CC BY-NC-SA: solo como señal). */
const genreNames = (entity: { genres?: RawNamed[]; tags?: RawNamed[] }) => [
  ...new Set(
    [...(entity.genres ?? []), ...(entity.tags ?? [])]
      .filter((tag) => tag.name && (tag.count ?? 0) > 0)
      .map((tag) => tag.name as string),
  ),
];

interface RawWork {
  id: string;
  title: string;
  aliases?: RawNamed[];
  genres?: RawNamed[];
  tags?: RawNamed[];
}

const parseWork = (raw: RawWork): MbWork => ({
  mbid: raw.id,
  title: raw.title,
  aliases: (raw.aliases ?? []).flatMap((alias) => alias.name ?? []),
  genres: genreNames(raw),
});

const phrase = (value: string) => `"${value.replace(/(["\\])/g, '\\$1')}"`;

function parseRelease(
  raw: NonNullable<RawRecording['releases']>[number],
  artistMbid: string,
): ReleaseCandidate | undefined {
  const group = raw['release-group'];
  if (!group?.id || !group.title) return undefined;
  const credit = raw['artist-credit'];
  return {
    releaseGroupId: group.id,
    title: group.title,
    ...(group['primary-type'] && { primaryType: group['primary-type'] }),
    secondaryTypes: group['secondary-types'] ?? [],
    ...(raw.date && { date: raw.date }),
    official: raw.status === 'Official',
    ownArtist: !credit || credit.some((entry) => entry.artist?.id === artistMbid),
  };
}

/** `maxPages` acota la búsqueda de grabaciones (la API tiene poco tiempo; la CLI usa todas). */
export function createMusicBrainz(http: SourceHttp, { maxPages = MAX_PAGES } = {}) {
  const get = <T>(path: string, params: Record<string, string>) =>
    http.get<T>(`${MUSICBRAINZ_URL}${path}?${new URLSearchParams({ ...params, fmt: 'json' })}`);

  async function search(
    query: string,
    artistMbid: string,
  ): Promise<
    | (SourceResult<RecordingCandidate[]> & { status: 'ok'; total: number; truncated?: boolean })
    | (SourceResult<RecordingCandidate[]> & { status: 'missing' | 'error' })
  > {
    const found = new Map<string, RecordingCandidate>();
    let total = 0;
    let last: SourceResult<{ count?: number; recordings?: RawRecording[] }>;
    for (let page = 0; page < maxPages; page += 1) {
      last = await get('/recording', { query, limit: String(PAGE), offset: String(page * PAGE) });
      if (last.status !== 'ok') return last;
      total = last.data.count ?? 0;
      for (const raw of last.data.recordings ?? []) {
        found.set(raw.id, {
          mbid: raw.id,
          title: raw.title,
          disambiguation: raw.disambiguation ?? '',
          ...(raw.length && { durationMs: raw.length }),
          releases: (raw.releases ?? []).flatMap(
            (release) => parseRelease(release, artistMbid) ?? [],
          ),
        });
      }
      if ((page + 1) * PAGE >= total) break;
    }
    const { url, retrievedAt } = last! as { url: string; retrievedAt: string };
    return found.size === 0
      ? { status: 'missing', url, retrievedAt }
      : {
          status: 'ok',
          data: [...found.values()],
          url,
          retrievedAt,
          total,
          truncated: total > maxPages * PAGE,
        };
  }

  return {
    async searchArtists(name: string): Promise<SourceResult<MbArtist[]>> {
      const result = await get<{
        artists?: {
          id: string;
          name: string;
          score?: number;
          disambiguation?: string;
          aliases?: RawNamed[];
        }[];
      }>('/artist', { query: `artist:${phrase(name)} OR alias:${phrase(name)}`, limit: '10' });
      return mapResult(result, ({ artists = [] }) =>
        artists.length === 0
          ? undefined
          : artists.map((artist) => ({
              mbid: artist.id,
              name: artist.name,
              aliases: (artist.aliases ?? []).flatMap((alias) => alias.name ?? []),
              score: artist.score ?? 0,
              disambiguation: artist.disambiguation ?? '',
            })),
      );
    },

    async artist(mbid: string): Promise<SourceResult<MbArtistDetail>> {
      const result = await get<{
        id: string;
        name: string;
        genres?: RawNamed[];
        tags?: RawNamed[];
        relations?: { type?: string; artist?: { id?: string; name?: string } }[];
        aliases?: RawNamed[];
      }>(`/artist/${mbid}`, { inc: 'genres+tags+artist-rels+aliases' });
      return mapResult(result, (raw) => ({
        mbid: raw.id,
        name: raw.name,
        aliases: (raw.aliases ?? []).flatMap((alias) => alias.name ?? []),
        genres: genreNames(raw),
        relations: (raw.relations ?? []).flatMap((relation) =>
          relation.type && relation.artist?.id && relation.artist.name
            ? [{ type: relation.type, name: relation.artist.name, mbid: relation.artist.id }]
            : [],
        ),
      }));
    },

    /**
     * Grabaciones del artista con ese título y sus lanzamientos. La paginación de la búsqueda no es
     * estable (repite y omite resultados), así que se suma una consulta acotada a lo oficial que no
     * es en vivo, donde está casi siempre la grabación original.
     */
    async recordings(
      title: string,
      artistMbid: string,
    ): Promise<SourceResult<RecordingCandidate[]> & { truncated?: boolean }> {
      const query = `recording:${phrase(title)} AND arid:${artistMbid}`;
      const all = await search(query, artistMbid);
      if (all.status !== 'ok') return all;
      if (all.total <= PAGE) return all;
      const official = await search(
        `${query} AND status:official AND NOT secondarytype:live`,
        artistMbid,
      );
      if (official.status === 'error') return official;
      const merged = new Map(
        [...(official.status === 'ok' ? official.data : []), ...all.data].map((r) => [r.mbid, r]),
      );
      return { ...all, data: [...merged.values()], truncated: merged.size < all.total };
    },

    /** Grabaciones conocidas por su identificador, con todos sus lanzamientos. */
    async recordingsById(
      mbids: readonly string[],
      artistMbid: string,
    ): Promise<SourceResult<RecordingCandidate[]>> {
      return search(mbids.map((mbid) => `rid:${mbid}`).join(' OR '), artistMbid);
    },

    async recording(mbid: string): Promise<SourceResult<MbRecordingDetail>> {
      const result = await get<RawRecording>(`/recording/${mbid}`, {
        inc: 'artist-credits+isrcs+work-rels+genres+tags',
      });
      return mapResult(result, (raw) => {
        const credits = raw['artist-credit'] ?? [];
        const artistMbid = credits[0]?.artist?.id;
        const workMbid = raw.relations?.find((rel) => rel.type === 'performance' && rel.work?.id)
          ?.work?.id;
        return {
          mbid: raw.id,
          title: raw.title,
          disambiguation: raw.disambiguation ?? '',
          ...(raw.length && { durationMs: raw.length }),
          ...(artistMbid && { artistMbid }),
          credit: credits
            .map((c) => `${c.name ?? c.artist?.name ?? ''}${c.joinphrase ?? ''}`)
            .join(''),
          isrcs: [...(raw.isrcs ?? [])].sort(),
          genres: genreNames(raw),
          ...(workMbid && { workMbid }),
        };
      });
    },

    async work(mbid: string): Promise<SourceResult<MbWork>> {
      const result = await get<RawWork>(`/work/${mbid}`, { inc: 'aliases+genres+tags' });
      return mapResult(result, parseWork);
    },

    /** Obras con ese título o alias: sirve para hallar el título en otra escritura. */
    async searchWorks(title: string): Promise<SourceResult<MbWork[]>> {
      const result = await get<{ works?: RawWork[] }>('/work', {
        query: `work:${phrase(title)} OR alias:${phrase(title)}`,
        limit: '10',
      });
      return mapResult(result, ({ works = [] }) =>
        works.length === 0 ? undefined : works.map(parseWork),
      );
    },

    async releaseGroupGenres(mbid: string): Promise<SourceResult<string[]>> {
      const result = await get<{ genres?: RawNamed[]; tags?: RawNamed[] }>(
        `/release-group/${mbid}`,
        { inc: 'genres+tags' },
      );
      return mapResult(result, genreNames);
    },
  };
}
export type MusicBrainz = ReturnType<typeof createMusicBrainz>;

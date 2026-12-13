import { mapResult, type SourceHttp, type SourceResult } from './http.ts';

export const LISTENBRAINZ_URL = 'https://api.listenbrainz.org/1';
const BATCH = 500;

export interface Popularity {
  listens: number;
  listeners: number;
}

export function createListenBrainz(http: SourceHttp) {
  return {
    /** Escuchas por grabación. Las que no tienen dato no aparecen (no valen cero). */
    async popularity(mbids: readonly string[]): Promise<SourceResult<Map<string, Popularity>>> {
      const result = await http.post<
        {
          recording_mbid: string;
          total_listen_count: number | null;
          total_user_count: number | null;
        }[]
      >(`${LISTENBRAINZ_URL}/popularity/recording`, {
        recording_mbids: [...mbids].sort().slice(0, BATCH),
      });
      return mapResult(result, (rows) => {
        const found = new Map(
          rows.flatMap((row) =>
            row.total_listen_count === null
              ? []
              : [
                  [
                    row.recording_mbid,
                    { listens: row.total_listen_count, listeners: row.total_user_count ?? 0 },
                  ] as const,
                ],
          ),
        );
        return found.size === 0 ? undefined : found;
      });
    },

    /** Grabaciones del artista, de más a menos escuchada. Exige token. */
    async topRecordings(artistMbid: string) {
      const result = await http.get<
        { recording_mbid: string; recording_name?: string; total_listen_count?: number | null }[]
      >(`${LISTENBRAINZ_URL}/popularity/top-recordings-for-artist/${artistMbid}`);
      return mapResult(result, (rows) =>
        rows.length === 0
          ? undefined
          : rows.map((row) => ({
              mbid: row.recording_mbid,
              name: row.recording_name ?? '',
              listens: row.total_listen_count ?? 0,
            })),
      );
    },
  };
}
export type ListenBrainz = ReturnType<typeof createListenBrainz>;

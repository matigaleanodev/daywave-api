import type { RecordingCandidate, ReleaseCandidate } from '../../src/catalog/album-year.ts';
import type { Sources } from '../../src/catalog/resolve.ts';
import type { SourceResult } from '../../src/catalog/sources/http.ts';
import type { MbRecordingDetail } from '../../src/catalog/sources/musicbrainz.ts';

/** Datos inventados: ninguna prueba depende de un proveedor real. */
export const ARTIST_A = '11111111-1111-1111-1111-111111111111';
export const ARTIST_B = '22222222-2222-2222-2222-222222222222';
export const REC_1 = 'aaaaaaaa-0000-0000-0000-000000000001';
export const REC_2 = 'aaaaaaaa-0000-0000-0000-000000000002';
export const WORK_1 = 'bbbbbbbb-0000-0000-0000-000000000001';
const URL = 'https://example.test';
const AT = '2027-01-01T00:00:00.000Z';

export const ok = <T>(data: T): SourceResult<T> => ({
  status: 'ok',
  data,
  url: URL,
  retrievedAt: AT,
});
export const missing = <T>(): SourceResult<T> => ({ status: 'missing', url: URL, retrievedAt: AT });
export const broken = <T>(): SourceResult<T> => ({
  status: 'error',
  url: URL,
  error: 'GET failed: server-error (HTTP 503)',
});

export const release = (
  title: string,
  date: string | undefined,
  extra: Partial<ReleaseCandidate> = {},
): ReleaseCandidate => ({
  releaseGroupId: `rg-${title}`,
  title,
  primaryType: 'Album',
  secondaryTypes: [],
  official: true,
  ownArtist: true,
  ...(date && { date }),
  ...extra,
});

export const recording = (
  mbid: string,
  title: string,
  releases: ReleaseCandidate[],
  extra: Partial<RecordingCandidate> = {},
): RecordingCandidate => ({
  mbid,
  title,
  disambiguation: '',
  durationMs: 200_000,
  releases,
  ...extra,
});

export interface FakeSong {
  title: string;
  artistName: string;
  artistMbid: string;
  recordings: RecordingCandidate[];
  workMbid?: string;
  genres?: string[];
  wikidataDate?: string;
  isrcs?: string[];
  /** Otras escrituras del título que conoce la obra. */
  workAliases?: string[];
  /** Grabaciones que la búsqueda por título omite y solo se conocen por su identificador. */
  unlisted?: RecordingCandidate[];
}

export interface Fault {
  artist?: boolean;
  wikidata?: boolean;
  listenbrainz?: boolean;
}

/** Fuentes en memoria sobre una lista de canciones ficticias. */
export function fakeSources(songs: FakeSong[], fault: Fault = {}): Sources {
  const byArtist = (mbid: string) => songs.filter((s) => s.artistMbid === mbid);
  const all = (s: FakeSong) => [...s.recordings, ...(s.unlisted ?? [])];
  const byRecording = (mbid: string) => songs.find((s) => all(s).some((r) => r.mbid === mbid));
  const workOf = (s: FakeSong) => ({
    mbid: s.workMbid!,
    title: s.title,
    aliases: s.workAliases ?? [],
    genres: [],
  });
  const detail = (song: FakeSong, candidate: RecordingCandidate): MbRecordingDetail => ({
    mbid: candidate.mbid,
    title: candidate.title,
    disambiguation: candidate.disambiguation,
    ...(candidate.durationMs && { durationMs: candidate.durationMs }),
    artistMbid: song.artistMbid,
    credit: song.artistName,
    isrcs: song.isrcs ?? [],
    genres: song.genres ?? [],
    ...(song.workMbid && { workMbid: song.workMbid }),
  });
  return {
    musicbrainz: {
      // El resolvedor del catálogo no usa las fechas de efemérides.
      artistLifeSpan: () => Promise.resolve(missing()),
      releaseGroupDate: () => Promise.resolve(missing()),
      recordingFirstRelease: () => Promise.resolve(missing()),
      async searchArtists(name) {
        if (fault.artist) return broken();
        const found = [...new Map(songs.map((s) => [s.artistMbid, s])).values()].filter(
          (s) => s.artistName.toLowerCase() === name.toLowerCase(),
        );
        return found.length === 0
          ? missing()
          : ok(
              found.map((s) => ({
                mbid: s.artistMbid,
                name: s.artistName,
                aliases: [],
                score: 100,
                disambiguation: 'ficticio',
              })),
            );
      },
      async artist(mbid) {
        const song = byArtist(mbid)[0];
        return song
          ? ok({ mbid, name: song.artistName, aliases: [], genres: ['rock'], relations: [] })
          : missing();
      },
      async recordings(title, artistMbid) {
        // Como la búsqueda real, solo trae las grabaciones que comparten alguna palabra.
        const words = title.toLowerCase().split(/\s+/);
        const found = byArtist(artistMbid)
          .flatMap((s) => s.recordings)
          .filter((r) => words.some((w) => r.title.toLowerCase().includes(w)));
        return found.length === 0 ? missing() : ok(found);
      },
      async recording(mbid) {
        const song = byRecording(mbid);
        return song
          ? ok(
              detail(
                song,
                all(song).find((r) => r.mbid === mbid)!,
              ),
            )
          : missing();
      },
      async recordingsById(mbids, artistMbid) {
        const found = byArtist(artistMbid)
          .flatMap(all)
          .filter((r) => mbids.includes(r.mbid));
        return found.length === 0 ? missing() : ok(found);
      },
      async work(mbid) {
        const song = songs.find((s) => s.workMbid === mbid);
        return song ? ok(workOf(song)) : missing();
      },
      async searchWorks(title) {
        const found = songs.filter(
          (s) => s.workMbid && [s.title, ...(s.workAliases ?? [])].includes(title),
        );
        return found.length === 0 ? missing() : ok(found.map(workOf));
      },
      releaseGroupGenres: async () => missing(),
    },
    listenbrainz: {
      async popularity(mbids) {
        if (fault.listenbrainz) return broken();
        return ok(new Map(mbids.map((mbid) => [mbid, { listens: 10, listeners: 4 }])));
      },
      async topRecordings(artistMbid) {
        if (fault.listenbrainz) return broken();
        const hidden = byArtist(artistMbid).flatMap((s) => s.unlisted ?? []);
        return hidden.length === 0
          ? missing()
          : ok(hidden.map((r) => ({ mbid: r.mbid, name: r.title, listens: 100 })));
      },
    },
    wikidata: {
      // El resolvedor del catálogo no usa las fechas de efemérides.
      datedStatements: () => Promise.resolve(missing()),
      async song({ work }) {
        if (fault.wikidata) return broken();
        const song = songs.find((s) => s.workMbid === work);
        return song?.wikidataDate
          ? ok({ item: 'Q1', date: song.wikidataDate, genres: [], otherItems: [] })
          : missing();
      },
    },
  };
}

export const SONG: FakeSong = {
  title: 'Faro Azul',
  artistName: 'Los Inventados',
  artistMbid: ARTIST_A,
  workMbid: WORK_1,
  genres: ['rock'],
  wikidataDate: '1991-05-01',
  isrcs: ['XX0000000001'],
  recordings: [recording(REC_1, 'Faro Azul', [release('Primer Disco', '1991-05-01')])],
};

export const clock = () => new Date(AT);
export const sequentialIds = () => {
  let next = 0;
  return (prefix: string) => `${prefix}_${String((next += 1)).padStart(3, '0')}`;
};

import { coreTitle } from '../shared/text.ts';
import {
  originalAlbumAndYear,
  recordingTypeOf,
  type AlbumYear,
  type RecordingCandidate,
} from './album-year.ts';
import { classifyGenre, genreOfTag } from './genre.ts';
import { artistNameOf } from './ids.ts';
import type { ListenBrainz, Popularity } from './sources/listenbrainz.ts';
import type { MbArtistDetail, MbRecordingDetail, MusicBrainz } from './sources/musicbrainz.ts';
import type { SourceResult } from './sources/http.ts';
import type { Wikidata } from './sources/wikidata.ts';
import type {
  Confidence,
  DataSource,
  Dimensions,
  ObservedRelease,
  GenreSignal,
  RecordingType,
  Recognition,
  ReviewCase,
  Sourced,
} from './types.ts';

export interface SongInput {
  title: string;
  artist: string;
  /** Datos ya aprobados: se contrastan, no se reemplazan. */
  editorial?: {
    album?: string | undefined;
    year?: number | undefined;
    artistMbid?: string | undefined;
    recordingMbid?: string | undefined;
    reference?: string | undefined;
    albumReference?: string | undefined;
    yearReference?: string | undefined;
  };
  /** Identificadores ya enlazados: orientan la búsqueda, sin cambiar procedencia ni cerrar casos. */
  known?: { artistMbid?: string | undefined; recordingMbid?: string | undefined };
}

/** Lo que las fuentes permiten afirmar de una canción, antes de darle identidad propia. */
export interface Draft {
  title: Sourced<string>;
  credit: Sourced<string>;
  artist: {
    name: Sourced<string>;
    mbid?: Sourced<string>;
    relations: MbArtistDetail['relations'];
  };
  mbWorkId?: Sourced<string>;
  recording: {
    mbid?: Sourced<string>;
    title: string;
    type: RecordingType;
    isrcs: string[];
    durationMs?: number;
    album?: Sourced<string>;
    year?: Sourced<number>;
    observed?: ObservedRelease;
  };
  genreSignals: GenreSignal[];
  genre: Sourced<'accepted' | 'rejected' | 'review'>;
  recognition: Recognition;
  cases: ReviewCase[];
  confidence: Confidence;
  dimensions: Dimensions;
  /** La pista editorial que resultó incompatible. */
  rejectedRecordingMbid?: string;
  /** El artista tal como se pidió: queda como alias para reencontrarlo. */
  inputArtist: string;
}

/** Marca un valor tomado del pedido porque la fuente no respondió: cualquier fuente lo mejora. */
export const PROVISIONAL = 'provisional';

export interface SourceFailure {
  source: DataSource;
  step: string;
  error: string;
}

export interface Resolution {
  draft: Draft;
  /** Fallos técnicos: no son ausencia de datos y no se guardan en el catálogo. */
  failures: SourceFailure[];
}

export interface Sources {
  musicbrainz: MusicBrainz;
  listenbrainz: ListenBrainz;
  wikidata: Wikidata;
}

const SPLIT_CREDIT = /\s+(?:y|&|and|feat\.?|ft\.?|con|with)\s+/i;
const DURATION_GAP_MS = 10_000;
const MAX_WORK_LOOKUPS = 3;
/** Grabaciones muy escuchadas del título que la búsqueda no trajo. */
const MAX_EXTRA_RECORDINGS = 8;
/** Una alternativa solo compite si se escucha al menos la mitad que la elegida. */
const RIVAL_SHARE = 0.5;

const hasOwnStudioRelease = (candidate: RecordingCandidate) =>
  candidate.releases.some(
    (r) =>
      r.official &&
      r.ownArtist &&
      !r.secondaryTypes.some((type) => type === 'Compilation' || type === 'Live'),
  );

/** El tipo de lanzamiento entre paréntesis no es parte del nombre del álbum. */
const albumKey = (album: string) =>
  coreTitle(album.replace(/\s*\((?:single|ep|banda sonora[^)]*|soundtrack[^)]*)\)/gi, ''));

/** "Título (Subtítulo)": algunas fuentes solo guardan una de las dos formas. */
const titleVariants = (title: string) => {
  // "(Reprise)" o "(Part 2)" nombran otra pista: sin el paréntesis sería la principal.
  if (/\((?:[^)]*\b)?(?:reprise|part|parte|pt|interlude|intro|outro)\b[^)]*\)/i.test(title)) {
    return [title];
  }
  const bare = title.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  // Un paréntesis en otra escritura es el título original: "One Summer's Day (あの夏へ)".
  const native = [...title.matchAll(/\(([^)]*)\)/g)]
    .map((match) => (match[1] ?? '').trim())
    .filter((inner) => inner && !/\p{Script=Latin}/u.test(inner) && /\p{L}/u.test(inner));
  return [...new Set([title, ...(bare ? [bare] : []), ...native])];
};
const sameTitle = (candidate: string, wanted: string) =>
  titleVariants(wanted).some((variant) => coreTitle(candidate) === coreTitle(variant));

/** Publicaciones que dicen algo de la grabación: oficiales, del artista y no mezclas de terceros. */
const validReleases = (candidate: RecordingCandidate) =>
  candidate.releases.filter(
    (r) => r.official && r.ownArtist && !r.secondaryTypes.includes('DJ-mix'),
  );
const releasedOn = (candidate: RecordingCandidate, album: string) =>
  validReleases(candidate).some((r) => albumKey(r.title) === albumKey(album));
const firstYear = (candidate: RecordingCandidate) => {
  const years = validReleases(candidate).flatMap((r) => (r.date ? Number(r.date.slice(0, 4)) : []));
  return years.length > 0 ? Math.min(...years) : undefined;
};

export function createResolver(
  { musicbrainz, listenbrainz, wikidata }: Sources,
  now: () => Date = () => new Date(),
) {
  return async function resolve(input: SongInput): Promise<Resolution> {
    const cases: ReviewCase[] = [];
    const failures: SourceFailure[] = [];
    const { editorial, known } = input;
    const stamp = now().toISOString();

    const take = <T>(result: SourceResult<T>, source: DataSource, step: string): T | undefined => {
      if (result.status === 'ok') return result.data;
      if (result.status === 'error') failures.push({ source, step, error: result.error });
      return undefined;
    };
    const sourced = <T>(
      value: T,
      source: DataSource,
      reference?: string,
      confidence: Confidence = 'high',
      retrievedAt = stamp,
    ): Sourced<T> => ({
      value,
      source,
      ...(reference !== undefined && { reference }),
      retrievedAt,
      confidence,
    });
    const from = <T>(result: SourceResult<unknown>, value: T, source: DataSource, c?: Confidence) =>
      sourced(value, source, result.url, c, result.status === 'error' ? stamp : result.retrievedAt);

    // 1. Artista.
    const { artist, candidates, searchTitle, homonyms } = await findArtist();
    const relationsResult = artist ? await musicbrainz.artist(artist.mbid) : undefined;
    const detail = relationsResult && take(relationsResult, 'musicbrainz', 'artist');

    async function findArtist(): Promise<{
      artist?: { mbid: string; name: string; result: SourceResult<unknown> };
      candidates: RecordingCandidate[];
      searchTitle?: SourceResult<unknown>;
      homonyms: boolean;
    }> {
      const recordingsOf = async (mbid: string) => {
        const matching = new Map<string, RecordingCandidate>();
        let result: Awaited<ReturnType<MusicBrainz['recordings']>> | undefined;
        for (const variant of titleVariants(input.title)) {
          const found = await musicbrainz.recordings(variant, mbid);
          const data = take(found, 'musicbrainz', 'recording search');
          for (const r of data ?? []) {
            if (sameTitle(r.title, input.title)) matching.set(r.mbid, r);
          }
          if (!result || found.status === 'ok') result = found;
          if (found.status === 'error') break;
        }
        return { matching: [...matching.values()], result: result! };
      };
      if (editorial?.artistMbid) {
        const result = await musicbrainz.artist(editorial.artistMbid);
        const data = take(result, 'musicbrainz', 'artist');
        const wanted = [input.artist, input.artist.split(SPLIT_CREDIT)[0] as string].map(
          artistNameOf,
        );
        if (data && [data.name, ...data.aliases].some((n) => wanted.includes(artistNameOf(n)))) {
          const { matching, result: search } = await recordingsOf(data.mbid);
          return {
            artist: { mbid: data.mbid, name: data.name, result },
            candidates: matching,
            searchTitle: search,
            homonyms: false,
          };
        }
        if (result.status !== 'error') {
          cases.push({
            field: 'hint',
            category: 'complementary',
            kind: 'contradiction',
            message: 'La pista editorial de artista no coincide con el nombre pedido; se buscó',
            values: [editorial.artistMbid, data?.name ?? 'no existe'],
          });
        }
      }
      const names = [input.artist];
      const principal = input.artist.split(SPLIT_CREDIT)[0];
      if (principal && principal !== input.artist) names.push(principal);
      for (const name of names) {
        const result = await musicbrainz.searchArtists(name);
        const found = take(result, 'musicbrainz', 'artist search') ?? [];
        const wanted = artistNameOf(name);
        const exact = found.filter(
          (a) =>
            a.mbid === known?.artistMbid ||
            [a.name, ...a.aliases].some((alias) => artistNameOf(alias) === wanted),
        );
        if (exact.length === 0) continue;
        // El puntaje de la búsqueda no decide entre nombres idénticos.
        const isKnown = (a: { mbid: string }) => a.mbid === known?.artistMbid;
        const close = [...exact.filter(isKnown), ...exact.filter((a) => !isKnown(a))].slice(0, 3);
        const tried = [];
        const before = failures.length;
        for (const candidate of close) {
          tried.push({ candidate, ...(await recordingsOf(candidate.mbid)) });
        }
        // Entre homónimos decide la evidencia: quién tiene esa canción.
        const withSong = tried.filter((t) => t.matching.length > 0);
        const album = editorial?.album;
        const onAlbum = album
          ? withSong.filter((t) => t.matching.some((r) => releasedOn(r, album)))
          : [];
        // Sin haber consultado a todos los homónimos y sin álbum que decida, no se elige.
        if (
          close.length > 1 &&
          failures.length > before &&
          !onAlbum[0] &&
          !tried.some((t) => isKnown(t.candidate))
        ) {
          return { candidates: [], homonyms: true };
        }
        const picked =
          tried.find((t) => t.candidate.mbid === known?.artistMbid) ??
          onAlbum[0] ??
          withSong[0] ??
          (tried[0] as (typeof tried)[number]);
        if (withSong.length > 1 && onAlbum.length !== 1) {
          cases.push({
            field: 'artist',
            category: 'discrepancy',
            kind: 'ambiguous',
            message: 'Artistas homónimos con una canción de ese título',
            values: withSong.map(
              (t) => `${t.candidate.name} (${t.candidate.disambiguation}) ${t.candidate.mbid}`,
            ),
          });
        }
        return {
          artist: { mbid: picked.candidate.mbid, name: picked.candidate.name, result },
          candidates: picked.matching,
          searchTitle: picked.result,
          homonyms: close.length > 1,
        };
      }
      if (!failures.length) {
        cases.push({
          field: 'artist',
          category: 'identification',
          kind: 'missing',
          message: 'Artista no encontrado',
        });
      }
      return { candidates: [], homonyms: false };
    }

    // 2. Grabación.
    const found = new Map(candidates.map((c) => [c.mbid, c]));
    let topResult: Awaited<ReturnType<ListenBrainz['topRecordings']>> | undefined;
    let top: { mbid: string; name: string; listens: number }[] = [];
    let titles = titleVariants(input.title);
    const matches = (name: string) => titles.some((t) => sameTitle(name, t));
    if (artist) {
      topResult = await listenbrainz.topRecordings(artist.mbid);
      top = take(topResult, 'listenbrainz', 'top recordings') ?? [];
      await addKnown();
      const hinted = editorial?.recordingMbid;
      if (hinted && !found.has(hinted)) {
        const extra = await musicbrainz.recordingsById([hinted], artist.mbid);
        for (const r of take(extra, 'musicbrainz', 'recording search') ?? []) found.set(r.mbid, r);
      }
      // Sin una grabación de estudio publicada, el título puede estar en otra escritura.
      if (![...found.values()].some(isUsable) && searchTitle?.status !== 'error') {
        await addByWorkAliases(artist.mbid);
      }
    }
    candidates.splice(0, candidates.length, ...found.values());

    function isUsable(c: RecordingCandidate) {
      return (
        recordingTypeOf(c) === 'studio' &&
        validReleases(c).length > 0 &&
        (!editorial?.album || releasedOn(c, editorial.album) || firstYear(c) === editorial.year)
      );
    }

    /** Las más escuchadas del título que la búsqueda omitió. */
    async function addKnown() {
      const missing = top
        .filter((row) => matches(row.name) && !found.has(row.mbid))
        .slice(0, MAX_EXTRA_RECORDINGS)
        .map((row) => row.mbid);
      if (!artist || missing.length === 0) return;
      const extra = await musicbrainz.recordingsById(missing, artist.mbid);
      for (const r of take(extra, 'musicbrainz', 'recording search') ?? []) {
        if (matches(r.title)) found.set(r.mbid, r);
      }
    }

    async function addByWorkAliases(artistMbid: string) {
      const linked = [...found.values()][0];
      const detail =
        linked && take(await musicbrainz.recording(linked.mbid), 'musicbrainz', 'work link');
      const works = detail?.workMbid
        ? [take(await musicbrainz.work(detail.workMbid), 'musicbrainz', 'work link')]
        : (take(await musicbrainz.searchWorks(input.title), 'musicbrainz', 'work link') ?? []);
      const known = new Map<string, string>();
      for (const work of works.slice(0, MAX_WORK_LOOKUPS)) {
        if (!work || ![work.title, ...work.aliases].some(matches)) continue;
        for (const name of [work.title, ...work.aliases]) {
          if (!matches(name)) known.set(name, work.mbid);
        }
      }
      // Primero las escrituras no latinas: las latinas suelen ser transliteraciones.
      const ordered = [...known.keys()].sort(
        (a, b) => Number(/\p{Script=Latin}/u.test(a)) - Number(/\p{Script=Latin}/u.test(b)),
      );
      const confirmed: string[] = [];
      for (const alias of ordered.slice(0, MAX_WORK_LOOKUPS)) {
        const result = await musicbrainz.recordings(alias, artistMbid);
        const hits = (take(result, 'musicbrainz', 'recording search') ?? []).filter((r) =>
          sameTitle(r.title, alias),
        );
        // El artista puede tener otra canción con ese nombre: debe enlazar la misma obra.
        const sample = [...hits]
          .sort((a, b) => validReleases(b).length - validReleases(a).length)
          .slice(0, MAX_WORK_LOOKUPS);
        for (const r of sample) {
          const data = take(await musicbrainz.recording(r.mbid), 'musicbrainz', 'work link');
          if (data?.workMbid !== known.get(alias)) continue;
          for (const hit of hits) found.set(hit.mbid, hit);
          confirmed.push(alias);
          break;
        }
      }
      if (confirmed.length > 0) {
        cases.push({
          field: 'title',
          category: 'complementary',
          kind: 'ambiguous',
          message: 'Resuelta por otra escritura del título que registra la obra',
          values: confirmed,
        });
      }
      titles = [...titles, ...confirmed];
    }

    if (artist && candidates.length === 0 && searchTitle?.status !== 'error') {
      cases.push({
        field: 'recording',
        category: 'identification',
        kind: 'missing',
        message: 'Sin grabaciones con ese título',
      });
    }
    const popularityResult =
      candidates.length > 0
        ? await listenbrainz.popularity(candidates.map((c) => c.mbid))
        : undefined;
    const popularity: Map<string, Popularity> =
      (popularityResult && take(popularityResult, 'listenbrainz', 'popularity')) ?? new Map();

    const studio = candidates.filter((c) => recordingTypeOf(c) === 'studio');
    const published = studio.filter((c) => validReleases(c).length > 0);
    const rule: AlbumYear | undefined =
      candidates.length > 0 ? originalAlbumAndYear(candidates) : undefined;
    const onOriginal = (c: RecordingCandidate) =>
      c.releases.some((r) => r.releaseGroupId === rule?.releaseGroupId);
    const onApproved = (c: RecordingCandidate) =>
      editorial?.album !== undefined && releasedOn(c, editorial.album);
    const ofApprovedYear = (c: RecordingCandidate) =>
      editorial?.year !== undefined && firstYear(c) === editorial.year;
    const listens = (c: RecordingCandidate) => popularity.get(c.mbid)?.listens ?? 0;
    const ranked = [
      ...(published.length > 0 ? published : studio.length > 0 ? studio : candidates),
    ].sort(
      (a, b) =>
        Number(onApproved(b)) - Number(onApproved(a)) ||
        Number(ofApprovedYear(b)) - Number(ofApprovedYear(a)) ||
        Number(onOriginal(b)) - Number(onOriginal(a)) ||
        Number(firstYear(b) === rule?.year) - Number(firstYear(a) === rule?.year) ||
        Number(hasOwnStudioRelease(b)) - Number(hasOwnStudioRelease(a)) ||
        listens(b) - listens(a) ||
        b.releases.length - a.releases.length ||
        a.mbid.localeCompare(b.mbid),
    );
    let chosen = ranked[0];
    let chosenDetail: MbRecordingDetail | undefined;
    let chosenResult: SourceResult<MbRecordingDetail> | undefined;
    let chosenSource: DataSource = 'musicbrainz';
    let rejectedRecordingMbid: string | undefined;

    /** Por qué una pista no sirve. La duración no cuenta. */
    function incompatibility(data: MbRecordingDetail, c: RecordingCandidate | undefined) {
      if (!matches(data.title)) return 'otro título';
      if (data.artistMbid !== artist?.mbid) return 'otro artista';
      const type = recordingTypeOf(c ?? { ...data, releases: [] });
      const requested = recordingTypeOf({ title: input.title, disambiguation: '' });
      // Un vivo consagrado aprobado con su álbum en vivo es legítimo.
      if (type !== requested && !(c && onApproved(c))) {
        return 'es otra versión (vivo, remix, mezcla o demo)';
      }
      if (!c) return undefined;
      if (validReleases(c).length === 0 && published.length > 0) {
        return 'solo aparece en publicaciones no oficiales o de terceros';
      }
      if (editorial?.album && !onApproved(c) && published.some(onApproved)) {
        return 'no está en el álbum aprobado y otra grabación sí';
      }
      return undefined;
    }

    if (editorial?.recordingMbid) {
      const result = await musicbrainz.recording(editorial.recordingMbid);
      const data = take(result, 'musicbrainz', 'recording');
      const listed = candidates.find((c) => c.mbid === editorial.recordingMbid);
      const reason = data && artist ? incompatibility(data, listed) : undefined;
      if (data && artist && !reason) {
        chosenDetail = data;
        chosenResult = result;
        chosenSource = 'editorial';
        chosen = listed ?? {
          mbid: data.mbid,
          title: data.title,
          disambiguation: data.disambiguation,
          releases: [],
        };
      } else if (result.status !== 'error' && artist) {
        rejectedRecordingMbid = editorial.recordingMbid;
        // Si se resolvió de nuevo sobre el álbum aprobado, el descarte solo se informa.
        const solved =
          chosen !== undefined &&
          chosen.mbid !== editorial.recordingMbid &&
          (!editorial.album || onApproved(chosen));
        cases.push({
          field: 'hint',
          category: solved ? 'complementary' : 'discrepancy',
          kind: 'contradiction',
          message: `Pista editorial de grabación descartada: ${reason ?? 'no existe'}`,
          values: [editorial.recordingMbid],
        });
      }
    }
    if (!chosenDetail && known?.recordingMbid) {
      chosen = candidates.find((c) => c.mbid === known.recordingMbid) ?? chosen;
    }
    if (chosen && !chosenDetail) {
      chosenResult = await musicbrainz.recording(chosen.mbid);
      chosenDetail = take(chosenResult, 'musicbrainz', 'recording');
    }
    const type = chosen ? recordingTypeOf(chosen) : 'studio';
    const requested = recordingTypeOf({ title: input.title, disambiguation: '' });
    if (chosen && type !== requested && !onApproved(chosen)) {
      cases.push({
        field: 'recording',
        category: 'discrepancy',
        kind: 'ambiguous',
        message: 'Solo se encontró otra versión (vivo, remix, mezcla o demo)',
        values: [chosen.mbid],
      });
    }
    // 7: el crédito combinado se redujo al artista principal.
    const credit = artistNameOf(chosenDetail?.credit ?? artist?.name ?? '');
    const partners = input.artist.split(SPLIT_CREDIT).slice(1);
    if (chosen && partners.some((name) => !credit.includes(artistNameOf(name)))) {
      cases.push({
        field: 'artist',
        category: onApproved(chosen) ? 'complementary' : 'discrepancy',
        kind: 'ambiguous',
        message: 'La grabación acredita solo a una parte del artista pedido',
        values: [chosenDetail?.credit ?? artist!.name],
      });
    }
    const rivals = ranked.filter(
      (c) =>
        hasOwnStudioRelease(c) &&
        c.durationMs &&
        (editorial?.album ? onApproved(c) : onOriginal(c)) &&
        listens(c) >= listens(chosen as RecordingCandidate) * RIVAL_SHARE,
    );
    const durations = rivals.map((c) => c.durationMs as number);
    if (
      chosenSource !== 'editorial' &&
      durations.length > 1 &&
      Math.max(...durations) - Math.min(...durations) > DURATION_GAP_MS
    ) {
      cases.push({
        field: 'recording',
        category: 'discrepancy',
        kind: 'ambiguous',
        message: 'Varias grabaciones de estudio posibles en el mismo lanzamiento',
        values: rivals
          .slice(0, 4)
          .map((c) => `${c.mbid} (${Math.round((c.durationMs ?? 0) / 1000)} s)`),
      });
    }

    // 3. Obra: la de la grabación elegida o, si no la enlaza, la de otra de estudio.
    let workMbid = chosenDetail?.workMbid;
    if (!workMbid && chosenDetail) {
      for (const other of ranked
        .filter((c) => c.mbid !== chosen?.mbid)
        .slice(0, MAX_WORK_LOOKUPS)) {
        const data = take(await musicbrainz.recording(other.mbid), 'musicbrainz', 'work link');
        if ((workMbid = data?.workMbid)) break;
      }
      if (!workMbid) {
        cases.push({
          field: 'work',
          category: 'complementary',
          kind: 'missing',
          message: 'MusicBrainz no enlaza la obra',
        });
      }
    }

    // 4. Álbum y año de la grabación elegida (no de la obra ni de otra interpretación).
    const own = chosen && validReleases(chosen).length > 0 ? chosen : undefined;
    // Nunca el de otra grabación: sin publicaciones válidas propias, queda pendiente.
    const albumYear = chosen ? originalAlbumAndYear([chosen], type) : rule;
    cases.push(...(albumYear?.cases ?? []));
    const year = editorial?.year ?? albumYear?.year;
    /** Lo aprobado coincide con lo que se sabe de la grabación elegida. */
    const yearAgrees = editorial?.year !== undefined && editorial.year === albumYear?.year;
    const albumListed = own !== undefined && onApproved(own);

    if (editorial?.year && albumYear?.year && editorial.year !== albumYear.year) {
      cases.push({
        field: 'year',
        category: 'discrepancy',
        kind: 'contradiction',
        message: 'El año aprobado difiere del de la grabación elegida',
        values: [`aprobado: ${editorial.year}`, `grabación: ${albumYear.year}`],
      });
    }
    if (
      editorial?.album &&
      albumYear?.album &&
      albumKey(editorial.album) !== albumKey(albumYear.album)
    ) {
      cases.push({
        field: 'album',
        category: albumListed ? 'complementary' : 'discrepancy',
        kind: 'contradiction',
        message: albumListed
          ? 'El álbum aprobado incluye la grabación, que se publicó antes en otro lanzamiento'
          : 'El álbum aprobado difiere del de la grabación elegida',
        values: [`aprobado: ${editorial.album}`, `original: ${albumYear.album}`],
      });
    }
    // Otra grabación del mismo título publicada antes: no se toma, pero se registra.
    if (own && rule?.year && albumYear?.year && rule.year < albumYear.year) {
      cases.push({
        field: 'earlier-recording',
        category: yearAgrees ? 'complementary' : 'discrepancy',
        kind: 'ambiguous',
        message: 'Hay otra grabación de este título publicada antes',
        values: [`${rule.album ?? '—'} (${rule.year})`],
      });
    }
    if (searchTitle?.status === 'ok' && (searchTitle as { truncated?: boolean }).truncated) {
      cases.push({
        field: 'search',
        category: 'complementary',
        kind: 'ambiguous',
        message: 'La búsqueda no devolvió todas las grabaciones del título',
      });
    }

    const wikidataResult = await wikidata.song({ work: workMbid, recording: chosen?.mbid });
    const song = take(wikidataResult, 'wikidata', 'song');
    if (!song && wikidataResult.status === 'missing' && chosen) {
      cases.push({
        field: 'wikidata',
        category: 'complementary',
        kind: 'missing',
        message: 'Sin ítem de Wikidata enlazado',
      });
    }
    const wikidataYear = song?.date ? Number(song.date.slice(0, 4)) : undefined;
    if (wikidataYear && year && wikidataYear !== year) {
      const later = wikidataYear > year;
      const isSingle =
        own !== undefined &&
        validReleases(own).some(
          (r) => r.primaryType === 'Single' && r.date?.startsWith(String(wikidataYear)),
        );
      cases.push({
        field: 'year',
        // Es otro hecho (sencillo, composición) solo si hay con qué sostener el año.
        category: yearAgrees || (later && isSingle) ? 'complementary' : 'discrepancy',
        kind: 'contradiction',
        message: later
          ? 'Wikidata da un año posterior (puede ser la fecha de un sencillo)'
          : 'Wikidata da un año anterior (puede ser la composición u otra grabación)',
        values: [`grabación: ${year}`, `Wikidata: ${wikidataYear}`],
      });
    }
    if (!year && !albumYear?.cases.length) {
      cases.push({
        field: 'year',
        category: 'identification',
        kind: 'missing',
        message: 'Año original sin resolver',
      });
    }

    // 5. Géneros (señales específicas; si no hay, las del álbum).
    const signals: GenreSignal[] = [];
    const addSignals = (
      names: readonly string[],
      scope: GenreSignal['scope'],
      source: DataSource,
    ) => signals.push(...names.map((name) => ({ name, scope, source })));
    addSignals(chosenDetail?.genres ?? [], 'specific', 'musicbrainz');
    if (workMbid) {
      addSignals(
        take(await musicbrainz.work(workMbid), 'musicbrainz', 'work genres')?.genres ?? [],
        'specific',
        'musicbrainz',
      );
    }
    addSignals(song?.genres ?? [], 'specific', 'wikidata');
    if (!signals.some((s) => genreOfTag(s.name)) && albumYear?.releaseGroupId) {
      addSignals(
        take(
          await musicbrainz.releaseGroupGenres(albumYear.releaseGroupId),
          'musicbrainz',
          'album genres',
        ) ?? [],
        'specific',
        'musicbrainz',
      );
    }
    addSignals(detail?.genres ?? [], 'artist', 'musicbrainz');
    const classification = classifyGenre(signals);
    if (classification !== 'accepted') {
      cases.push({
        field: 'genre',
        // La clasificación automática no invalida una selección ya aprobada.
        category: classification === 'rejected' ? 'discrepancy' : 'complementary',
        kind: signals.some((s) => s.scope === 'specific') ? 'ambiguous' : 'missing',
        message:
          classification === 'rejected'
            ? 'Las señales específicas son de un género excluido'
            : 'Género sin señales específicas claras',
      });
    }

    // 6. Reconocimiento. Sin dato no es cero.
    const recognition: Recognition = {};
    const counted = candidates.filter((c) => popularity.has(c.mbid));
    if (popularityResult && counted.length > 0) {
      recognition.listens = from(
        popularityResult,
        counted.reduce((sum, c) => sum + listens(c), 0),
        'listenbrainz',
      );
      recognition.listenersFloor = from(
        popularityResult,
        Math.max(...counted.map((c) => popularity.get(c.mbid)?.listeners ?? 0)),
        'listenbrainz',
      );
    }
    const single = chosen && popularity.get(chosen.mbid);
    if (popularityResult && single) {
      recognition.recordingListens = from(popularityResult, single.listens, 'listenbrainz');
    }
    if (topResult && candidates.length > 0) {
      // La posición se calcula después de agrupar por título: un título, un puesto.
      const groups = [...new Set(top.map((row) => coreTitle(row.name)))];
      const ids = new Set(candidates.map((c) => c.mbid));
      const hit = top.find((row) => ids.has(row.mbid) || matches(row.name));
      if (hit) {
        recognition.artistRank = from(
          topResult,
          groups.indexOf(coreTitle(hit.name)) + 1,
          'listenbrainz',
          'medium',
        );
      }
    }
    if (song) recognition.wikidataItem = from(wikidataResult, song.item, 'wikidata');

    // 7. Confianza por dimensión. Lo complementario que falta no la baja.
    const open = (...fields: string[]) =>
      cases.some((c) => c.category !== 'complementary' && fields.includes(c.field));
    const grade = (present: boolean, doubtful: boolean, corroborated: boolean): Confidence =>
      !present || doubtful ? 'low' : corroborated ? 'high' : 'medium';
    const dimensions: Dimensions = {
      work: grade(!!artist, open('artist', 'work'), !!workMbid),
      recording: grade(
        !!chosenDetail,
        open('recording', 'hint', 'artist'),
        chosenSource === 'editorial' ||
          (chosen !== undefined && onApproved(chosen)) ||
          published.length === 1,
      ),
      album: grade(
        !!(editorial?.album ?? albumYear?.album),
        open('album'),
        editorial?.album === undefined
          ? wikidataYear !== undefined && wikidataYear === year
          : albumListed && albumKey(editorial.album) === albumKey(albumYear?.album ?? ''),
      ),
      year: grade(
        !!year,
        open('year', 'earlier-recording'),
        yearAgrees || (wikidataYear !== undefined && wikidataYear === year),
      ),
      recognition: grade(
        !!(recognition.listens || recognition.wikidataItem),
        false,
        !!recognition.listens && !!(recognition.artistRank || recognition.wikidataItem),
      ),
    };
    const data = [dimensions.work, dimensions.recording, dimensions.album, dimensions.year];
    const confidence: Confidence = data.includes('low')
      ? 'low'
      : data.includes('medium')
        ? 'medium'
        : 'high';

    // Un paso que falló no prueba una ausencia: se informa como error, no como dato faltante.
    const failed = (...steps: string[]) => failures.some((f) => steps.includes(f.step));
    const unproven = new Set<string>(
      [
        failed('artist search', 'artist') && [
          'artist',
          'recording',
          'work',
          'album',
          'year',
          'genre',
          'wikidata',
        ],
        failed('recording search') && ['recording', 'work', 'album', 'year', 'genre', 'wikidata'],
        failed('recording', 'work link') && ['work', 'genre', 'wikidata'],
        failed('work genres', 'album genres', 'song') && ['genre'],
      ].flatMap((fields) => fields || []),
    );
    const proven = cases.filter((c) => !(c.kind === 'missing' && unproven.has(c.field)));

    const editorialRef = editorial?.reference;
    const album =
      editorial?.album !== undefined
        ? sourced(
            editorial.album,
            'editorial',
            editorial.albumReference ?? editorialRef,
            dimensions.album,
          )
        : albumYear?.album !== undefined
          ? sourced(albumYear.album, 'rule', searchTitle?.url, dimensions.album)
          : undefined;
    const originalYear =
      editorial?.year !== undefined
        ? sourced(
            editorial.year,
            'editorial',
            editorial.yearReference ?? editorialRef,
            dimensions.year,
          )
        : albumYear?.year !== undefined
          ? sourced(albumYear.year, 'rule', searchTitle?.url, dimensions.year)
          : undefined;

    const singleDate = own
      ? validReleases(own)
          .flatMap((r) => (r.primaryType === 'Single' && r.date ? r.date : []))
          .sort()[0]
      : undefined;
    const draft: Draft = {
      title: sourced(input.title, 'editorial', editorialRef),
      credit:
        chosenDetail && chosenResult
          ? from(chosenResult, chosenDetail.credit, 'musicbrainz')
          : sourced(input.artist, 'editorial', PROVISIONAL, 'low'),
      inputArtist: input.artist,
      artist: {
        name:
          artist && detail
            ? from(artist.result, detail.name, 'musicbrainz', homonyms ? 'medium' : 'high')
            : sourced(input.artist, 'editorial', PROVISIONAL, 'low'),
        ...(artist && { mbid: from(artist.result, artist.mbid, 'musicbrainz') }),
        relations: detail?.relations ?? [],
      },
      recording: {
        ...(chosenDetail &&
          chosenResult && {
            mbid: from(chosenResult, chosenDetail.mbid, chosenSource),
          }),
        title: chosenDetail?.title ?? input.title,
        type,
        isrcs: chosenDetail?.isrcs ?? [],
        ...(chosenDetail?.durationMs && { durationMs: chosenDetail.durationMs }),
        ...(album && { album }),
        ...(originalYear && { year: originalYear }),
        ...((albumYear || song?.date) && {
          observed: {
            ...(albumYear?.album !== undefined && { album: albumYear.album }),
            ...(albumYear?.year !== undefined && { year: albumYear.year }),
            ...(albumYear?.releaseGroupId !== undefined && {
              releaseGroupMbid: albumYear.releaseGroupId,
            }),
            ...(singleDate !== undefined && { singleDate }),
            ...(song?.date && { wikidataDate: song.date }),
          },
        }),
      },
      genreSignals: signals,
      genre: sourced(classification, 'rule'),
      recognition,
      cases: proven,
      confidence,
      dimensions,
      ...(rejectedRecordingMbid && { rejectedRecordingMbid }),
    };
    if (workMbid && chosenResult) draft.mbWorkId = from(chosenResult, workMbid, 'musicbrainz');
    return { draft, failures };
  };
}
export type Resolver = ReturnType<typeof createResolver>;

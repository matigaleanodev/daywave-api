import { isDeepStrictEqual } from 'node:util';
import { coreTitle } from '../shared/text.ts';
import { randomId, titleKeyOf, xrefKeys, type IdFactory } from './ids.ts';
import type { CatalogRepository, XrefWrite } from './repository.ts';
import { PROVISIONAL, type Draft, type SongInput } from './resolve.ts';
import type { Artist, Recording, ReviewCase, Sourced, Work } from './types.ts';

export type SaveOutcome = 'created' | 'updated' | 'unchanged';

export interface SaveResult {
  outcome: SaveOutcome;
  work: Work;
  /** La grabación que corresponde a lo pedido (no necesariamente la preferida de la obra). */
  recordingId: string;
}

export type CorrectableField = 'title' | 'album' | 'year' | 'genre' | 'work-mbid';

export interface Correction {
  field: CorrectableField;
  value: string;
  /** De dónde sale el dato correcto. */
  source: string;
  reason: string;
}

export class CatalogInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogInputError';
  }
}

const editorialOnly = <T>(data: Sourced<T> | undefined) =>
  data?.source === 'editorial' ? data : undefined;

/** Los casos de `next` que no estaban ya. */
const unseen = (next: readonly ReviewCase[], current: readonly ReviewCase[]) =>
  next.filter((c) => !current.some((o) => o.field === c.field && o.message === c.message));

/** La selección trae datos aprobados que no son los de esa grabación: habla de otra. */
function otherSelection(next: Draft['recording'], known: Recording): boolean {
  const album = editorialOnly(next.album)?.value;
  const year = editorialOnly(next.year)?.value;
  const albums = [known.album?.value, known.observed?.album].flatMap((a) =>
    a === undefined ? [] : [coreTitle(a)],
  );
  const years = [known.year?.value, known.observed?.year].filter((y) => y !== undefined);
  return (
    (album !== undefined && albums.length > 0 && !albums.includes(coreTitle(album))) ||
    (year !== undefined && years.length > 0 && !years.includes(year))
  );
}

/** Compara sin la fecha de consulta: volver a preguntar lo mismo no es un cambio. */
function withoutTimestamps(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTimestamps);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, v]) => key !== 'retrievedAt' && v !== undefined)
      .map(([key, v]) => [key, withoutTimestamps(v)]),
  );
}

/** Un dato editorial nunca se pisa; un dato ausente ahora no borra el que ya había. */
function keep<T>(current: Sourced<T> | undefined, next: Sourced<T> | undefined) {
  if (!current) return next;
  if (!next) return current;
  if (next.reference === PROVISIONAL) return current;
  if (current.reference === PROVISIONAL) return next;
  if (current.reference?.startsWith('correct:')) return current;
  if (current.source === 'editorial' && next.source !== 'editorial') return current;
  return isDeepStrictEqual(withoutTimestamps(current), withoutTimestamps(next)) ? current : next;
}

/** Campos de la obra que cambian entre dos versiones, sin contar consultas repetidas. */
export function changedFields(before: Work, after: Work): string[] {
  const ignored = new Set(['log', 'version']);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((key) => !ignored.has(key))
    .filter(
      (key) =>
        !isDeepStrictEqual(
          withoutTimestamps(before[key as keyof Work]),
          withoutTimestamps(after[key as keyof Work]),
        ),
    )
    .sort();
}

/** Lo que se pregunta a las fuentes al volver a enriquecer: lo aprobado se contrasta, no se pide. */
export function enrichmentInput(work: Work, artist: Artist | null): SongInput {
  const recording = work.recordings.find((r) => r.id === work.preferredRecordingId);
  const album = editorialOnly(recording?.album);
  const year = editorialOnly(recording?.year);
  const approved = editorialOnly(recording?.mbid);
  return {
    title: work.title.value,
    artist: artist?.name.value ?? work.credit.value,
    editorial: {
      album: album?.value,
      albumReference: album?.reference,
      year: year?.value,
      yearReference: year?.reference,
      recordingMbid: approved?.value,
      reference: work.title.reference,
    },
    known: { artistMbid: artist?.mbid?.value, recordingMbid: recording?.mbid?.value },
  };
}

const optional = <K extends string, V>(key: K, value: V | undefined) =>
  (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };

function mergeRecognition(
  current: Work['recognition'],
  next: Work['recognition'],
  degraded: boolean,
): Work['recognition'] {
  const keys = [
    'listens',
    'listenersFloor',
    'recordingListens',
    'artistRank',
    'wikidataItem',
  ] as const;
  return Object.fromEntries(
    keys.flatMap((key) => {
      const before = current[key] as Sourced<unknown> | undefined;
      const after = next[key] as Sourced<unknown> | undefined;
      const value = degraded && before ? before : keep(before, after);
      return value === undefined ? [] : [[key, value]];
    }),
  ) as Work['recognition'];
}

export function createCatalogService(
  repository: CatalogRepository,
  { newId = randomId, now = () => new Date() }: { newId?: IdFactory; now?: () => Date } = {},
) {
  const stamp = () => now().toISOString();

  /** Sigue la cadena de fusiones hasta la obra vigente. */
  async function currentWork(id: string): Promise<Work | null> {
    let work = await repository.getWork(id);
    for (let hops = 0; work?.mergedInto && hops < 10; hops += 1) {
      work = await repository.getWork(work.mergedInto);
    }
    return work;
  }

  async function findArtist(draft: Draft): Promise<Artist | null> {
    const mbid = draft.artist.mbid?.value;
    const id =
      (mbid ? await repository.getXref(xrefKeys.artist(mbid)) : null) ??
      (await repository.getXref(xrefKeys.artistName(draft.artist.name.value))) ??
      (await repository.getXref(xrefKeys.artistName(draft.inputArtist)));
    const found = id ? await repository.getArtist(id) : null;
    // Mismo nombre con otro MBID es otro artista.
    return found && mbid && found.mbid && found.mbid.value !== mbid ? null : found;
  }

  async function findWork(draft: Draft, artistId: string | undefined) {
    const keys = [
      draft.recording.mbid && xrefKeys.recording(draft.recording.mbid.value),
      draft.mbWorkId && xrefKeys.work(draft.mbWorkId.value),
      artistId && xrefKeys.title(artistId, draft.title.value),
    ].filter((key): key is string => Boolean(key));
    const found = new Map<string, Work>();
    for (const key of keys) {
      const id = await repository.getXref(key);
      const work = id ? await currentWork(id) : null;
      if (!work) continue;
      // El título solo no une obras distintas que MusicBrainz ya distingue. Un MBID ya
      // enlazado (incluso tras fusionar o corregir) sí manda.
      const otherWork =
        key.startsWith('title#') &&
        draft.mbWorkId &&
        work.mbWorkId &&
        work.mbWorkId.value !== draft.mbWorkId.value;
      if (!otherWork) found.set(work.id, work);
    }
    return [...found.values()];
  }

  /** Posibles duplicados entre artistas (covers sin obra enlazada): van a revisión. */
  async function titleCollisions(work: Work): Promise<ReviewCase[]> {
    const key = titleKeyOf(work.title.value);
    const others = (await repository.listWorks()).filter(
      (other) =>
        other.id !== work.id &&
        !other.mergedInto &&
        titleKeyOf(other.title.value) === key &&
        (work.identity === 'provisional' || other.identity === 'provisional'),
    );
    return others.length === 0
      ? []
      : [
          {
            field: 'identity',
            category: 'discrepancy',
            kind: 'ambiguous',
            message: 'Mismo título en otra obra: puede ser una versión de la misma',
            values: others.map((o) => `${o.id} ${o.credit.value}`).sort(),
          },
        ];
  }

  function mergeRecording(
    current: Recording | undefined,
    draft: Draft['recording'],
    performer: { artistId: string; credit: string },
  ): Recording {
    return {
      id: current?.id ?? newId('rec'),
      artistId: current?.artistId ?? performer.artistId,
      credit: performer.credit,
      ...optional('mbid', keep(current?.mbid, draft.mbid)),
      title: draft.mbid || !current ? draft.title : current.title,
      type: draft.mbid || !current ? draft.type : current.type,
      isrcs: draft.isrcs.length > 0 ? draft.isrcs : (current?.isrcs ?? []),
      ...optional('durationMs', draft.durationMs ?? current?.durationMs),
      ...optional('album', keep(current?.album, draft.album)),
      ...optional('year', keep(current?.year, draft.year)),
      ...optional('observed', draft.observed ?? current?.observed),
    };
  }

  /** Puntero nuevo solo si la clave está libre; una ocupada por otra cosa no se roba. */
  async function claimXref(writes: XrefWrite[], key: string, target: string) {
    const current = await repository.getXref(key);
    if (current === null && !writes.some((w) => w.key === key)) writes.push({ key, target });
    return current === null || current === target;
  }

  return {
    currentWork,

    async findByTitleAndArtist(title: string, artistName: string): Promise<Work | null> {
      const artistId = await repository.getXref(xrefKeys.artistName(artistName));
      const id = artistId ? await repository.getXref(xrefKeys.title(artistId, title)) : null;
      return id ? currentWork(id) : null;
    },

    /**
     * Incorpora lo resuelto: reutiliza la identidad si ya existe y no escribe si nada cambia.
     * `complete: false` (alguna fuente falló) no reemplaza casos ni rebaja datos ya guardados.
     */
    async save(
      draft: Draft,
      { failed = [] }: { failed?: readonly string[] } = {},
    ): Promise<SaveResult> {
      const existingArtist = await findArtist(draft);
      const artist: Artist = {
        id: existingArtist?.id ?? newId('art'),
        name: keep(existingArtist?.name, draft.artist.name) as Sourced<string>,
        ...optional('mbid', keep(existingArtist?.mbid, draft.artist.mbid)),
        relations: draft.artist.relations.length
          ? draft.artist.relations
          : (existingArtist?.relations ?? []),
        version: existingArtist?.version ?? 0,
      };
      const artistChanged =
        !existingArtist ||
        !isDeepStrictEqual(withoutTimestamps(artist), withoutTimestamps(existingArtist));
      if (artistChanged) artist.version += 1;

      const matches = await findWork(draft, existingArtist?.id);
      const current = matches[0];
      // Otro intérprete de la misma obra: su grabación se suma sin tocar los datos de la obra.
      const cover = current !== undefined && current.artistIds[0] !== artist.id;
      const own = (current?.recordings ?? []).filter((r) => r.artistId === artist.id);
      const preferred = own.find((r) => r.id === current?.preferredRecordingId);
      let sameRecording = [...(preferred ? [preferred] : []), ...own].find(
        (r) => !draft.recording.mbid || !r.mbid || r.mbid.value === draft.recording.mbid.value,
      );
      const handCorrected = [preferred?.album, preferred?.year].some((d) =>
        d?.reference?.startsWith('correct:'),
      );
      const rejected =
        preferred !== undefined && preferred.mbid?.value === draft.rejectedRecordingMbid;
      // Con alguna fuente caída puede elegirse otra grabación por falta de datos, y lo corregido
      // a mano sigue a la grabación que se corrigió: en ambos casos no se suma otra, salvo que
      // los datos aprobados digan que se pidió una distinta.
      const known = preferred ?? own[0];
      const keepKnown =
        !sameRecording &&
        known !== undefined &&
        (failed.length > 0 || (handCorrected && !rejected)) &&
        !otherSelection(draft.recording, known);
      if (keepKnown) sameRecording = known;
      const merged = mergeRecording(sameRecording, draft.recording, {
        artistId: artist.id,
        credit: draft.credit.value,
      });
      // Con MusicBrainz o Wikidata caídos, lo ya guardado manda y solo se completa lo que faltaba.
      const degraded = current !== undefined && failed.includes('musicbrainz');
      const noWikidata = current !== undefined && failed.includes('wikidata');
      // Lo aprobado entra aunque una fuente falle.
      const approved = sameRecording && {
        ...optional('album', keep(sameRecording.album, editorialOnly(draft.recording.album))),
        ...optional('year', keep(sameRecording.year, editorialOnly(draft.recording.year))),
      };
      const recording =
        sameRecording && (keepKnown || degraded)
          ? { ...(keepKnown ? {} : merged), ...sameRecording, ...approved }
          : merged;
      // Otra grabación de la misma obra (cover u otra interpretación) no habla por la obra.
      const secondary =
        current !== undefined && recording.id !== current.preferredRecordingId && !rejected;
      // Un enlace de obra ya hecho no cambia solo porque otra consulta dé otro.
      const mbWorkId = current?.mbWorkId ?? draft.mbWorkId;
      const corrected = current?.genre.source === 'editorial';
      // Lo que la obra afirma de sí misma no cambia por otra interpretación.
      const frozen = degraded || secondary;
      // Cover u otra interpretación: sus casos van aparte y, si no cambian, no se reordenan.
      const tagged = draft.cases.map((c) => ({ ...c, recordingId: recording.id }));
      const sameCases = isDeepStrictEqual(
        current?.cases.filter((c) => c.recordingId === recording.id),
        tagged,
      );
      // Sin el dato aprobado a mano no se puede volver a comparar: la discrepancia sigue abierta.
      const pending = (current?.cases ?? []).filter(
        (c) =>
          !secondary &&
          !degraded &&
          !c.recordingId &&
          c.category === 'discrepancy' &&
          (c.field === 'album' || c.field === 'year') &&
          recording[c.field]?.source === 'editorial' &&
          draft.recording[c.field]?.source !== 'editorial' &&
          unseen([c], draft.cases).length > 0,
      );
      const work: Work = {
        id: current?.id ?? newId('wrk'),
        title: keep(current?.title, frozen ? undefined : draft.title) ?? draft.title,
        artistIds: current?.artistIds ?? [artist.id],
        credit: keep(current?.credit, frozen ? undefined : draft.credit) ?? draft.credit,
        ...optional('mbWorkId', mbWorkId),
        identity: mbWorkId ? 'linked' : 'provisional',
        recordings: sameRecording
          ? (current as Work).recordings.map((r) => (r.id === recording.id ? recording : r))
          : [...(current?.recordings ?? []), recording],
        // Una pista editorial descartada deja de ser la grabación preferida.
        preferredRecordingId:
          current && !(rejected && !cover) ? current.preferredRecordingId : recording.id,
        genreSignals: frozen ? current!.genreSignals : draft.genreSignals,
        genre:
          corrected || frozen || noWikidata
            ? current!.genre
            : (keep(current?.genre, draft.genre) as Work['genre']),
        recognition: secondary
          ? current!.recognition
          : mergeRecognition(current?.recognition ?? {}, draft.recognition, degraded),
        verification: 'unverified',
        confidence: frozen || pending.length > 0 ? current!.confidence : draft.confidence,
        ...optional(
          'dimensions',
          frozen || pending.length > 0 ? current!.dimensions : draft.dimensions,
        ),
        cases: secondary
          ? sameCases
            ? current!.cases
            : [...current!.cases.filter((c) => c.recordingId !== recording.id), ...tagged]
          : degraded
            ? [...current!.cases, ...unseen(draft.cases, current!.cases)]
            : [
                ...draft.cases,
                ...pending,
                ...(noWikidata
                  ? unseen(
                      current!.cases.filter((c) => c.message.includes('Wikidata')),
                      [...draft.cases, ...pending],
                    )
                  : []),
                ...(current?.cases ?? []).filter(
                  (c) => c.recordingId && c.recordingId !== recording.id,
                ),
              ],
        log: current?.log ?? [],
        version: current?.version ?? 0,
      };

      // Las correcciones resuelven sus casos: no se reabren al volver a enriquecer.
      const fixed = new Set<string>(
        [
          recording.album?.source === 'editorial' &&
            recording.album.reference?.startsWith('correct:') &&
            'album',
          recording.year?.source === 'editorial' &&
            recording.year.reference?.startsWith('correct:') &&
            'year',
          corrected && 'genre',
          mbWorkId?.source === 'editorial' && 'work',
        ].filter((field): field is string => Boolean(field)),
      );
      const extra: ReviewCase[] = [];
      if (
        draft.mbWorkId &&
        work.mbWorkId &&
        work.mbWorkId.source !== 'editorial' &&
        draft.mbWorkId.value !== work.mbWorkId.value &&
        !secondary
      ) {
        extra.push({
          field: 'work',
          category: 'discrepancy',
          kind: 'contradiction',
          message: 'MusicBrainz enlaza otra obra distinta de la guardada',
          values: [work.mbWorkId.value, draft.mbWorkId.value],
        });
      }
      if (matches.length > 1) {
        extra.push({
          field: 'identity',
          category: 'discrepancy',
          kind: 'ambiguous',
          message: 'Varias obras coinciden: revisar y fusionar si son la misma',
          values: matches.map((m) => m.id).sort(),
        });
      }
      extra.push(...(await titleCollisions(work)));
      work.cases = [
        ...work.cases.filter(
          (c) =>
            c.field !== 'identity' &&
            // Lo corregido cierra los casos de esa grabación y de la obra, no los de un cover.
            ((c.recordingId !== undefined && c.recordingId !== recording.id) ||
              !fixed.has(c.field)),
        ),
        ...extra,
      ];
      if (extra.length > 0) work.confidence = 'low';
      const verified =
        current?.verification === 'verified' &&
        (secondary || recording.id === current.preferredRecordingId);
      work.verification = work.cases.length > 0 ? 'review' : verified ? 'verified' : 'unverified';

      const xrefs: XrefWrite[] = [];
      await claimXref(xrefs, xrefKeys.artistName(artist.name.value), artist.id);
      await claimXref(xrefs, xrefKeys.artistName(draft.inputArtist), artist.id);
      if (artist.mbid) await claimXref(xrefs, xrefKeys.artist(artist.mbid.value), artist.id);
      await claimXref(xrefs, xrefKeys.title(artist.id, work.title.value), work.id);
      if (work.mbWorkId) await claimXref(xrefs, xrefKeys.work(work.mbWorkId.value), work.id);
      if (recording.mbid) await claimXref(xrefs, xrefKeys.recording(recording.mbid.value), work.id);
      for (const isrc of recording.isrcs) await claimXref(xrefs, xrefKeys.isrc(isrc), work.id);

      const workChanged =
        !current || !isDeepStrictEqual(withoutTimestamps(work), withoutTimestamps(current));
      if (workChanged) {
        work.version += 1;
        work.log = [
          ...work.log,
          {
            at: stamp(),
            action: current ? 'enriched' : 'created',
            detail: current ? 'cambios de fuentes' : 'alta',
          },
        ];
      }
      await repository.commit({
        ...(workChanged && { works: [work] }),
        ...(artistChanged && { artists: [artist] }),
        xrefs,
      });
      const outcome = !current ? 'created' : workChanged ? 'updated' : 'unchanged';
      return { outcome, work: workChanged ? work : (current as Work), recordingId: recording.id };
    },

    /** Corrección editorial: manda sobre las fuentes y no se pisa al volver a enriquecer. */
    async correct(workId: string, { field, value, source, reason }: Correction): Promise<Work> {
      const work = await repository.getWork(workId);
      if (!work) throw new CatalogInputError(`No existe la obra ${workId}`);
      if (work.mergedInto) {
        throw new CatalogInputError(`${workId} está fusionada en ${work.mergedInto}`);
      }
      if (!value.trim() || !source.trim() || !reason.trim()) {
        throw new CatalogInputError('Una corrección necesita valor, fuente y motivo');
      }
      const sourced = <T>(data: T): Sourced<T> => ({
        value: data,
        source: 'editorial',
        reference: `correct: ${source}`,
        retrievedAt: stamp(),
        confidence: 'high',
      });
      const next = structuredClone(work);
      const recording = next.recordings.find(
        (r) => r.id === next.preferredRecordingId,
      ) as Recording;
      const xrefs: XrefWrite[] = [];
      switch (field) {
        case 'title': {
          next.title = sourced(value);
          const artistId = next.artistIds[0] as string;
          if (!(await claimXref(xrefs, xrefKeys.title(artistId, value), next.id))) {
            throw new CatalogInputError('Otra obra del artista ya usa ese título');
          }
          break;
        }
        case 'album':
          recording.album = sourced(value);
          break;
        case 'year': {
          const year = Number(value);
          if (!Number.isInteger(year) || year < 1000 || year > 2999) {
            throw new CatalogInputError('El año debe tener cuatro cifras');
          }
          recording.year = sourced(year);
          break;
        }
        case 'genre':
          if (value !== 'accepted' && value !== 'rejected' && value !== 'review') {
            throw new CatalogInputError('El género se corrige como accepted, rejected o review');
          }
          next.genre = sourced(value);
          break;
        case 'work-mbid':
          if (!(await claimXref(xrefs, xrefKeys.work(value), next.id))) {
            throw new CatalogInputError('Ese MBID de obra ya es de otra obra: fusionar');
          }
          next.mbWorkId = sourced(value);
          next.identity = 'linked';
          break;
      }
      const resolved = field === 'work-mbid' ? 'work' : field;
      next.cases = next.cases.filter((c) => c.field !== resolved || c.recordingId !== undefined);
      next.verification = next.cases.length > 0 ? 'review' : 'verified';
      next.version += 1;
      next.log.push({ at: stamp(), action: 'corrected', detail: `${field}: ${reason}` });
      await repository.commit({ works: [next], xrefs });
      return next;
    },

    /** Dos obras resultan ser la misma: una apunta a la otra y sus referencias se mudan. */
    async merge(fromId: string, intoId: string, reason: string): Promise<Work> {
      const [source, target] = await Promise.all([
        repository.getWork(fromId),
        repository.getWork(intoId),
      ]);
      if (!source || !target) throw new CatalogInputError('Ambas obras deben existir');
      if (source.id === target.id || source.mergedInto || target.mergedInto) {
        throw new CatalogInputError('Las obras deben ser distintas y estar sin fusionar');
      }
      if (!reason.trim()) throw new CatalogInputError('Una fusión necesita motivo');
      // Sus reclamos y entradas quedarían apuntando a una obra retirada y la obra evadiría D-1.
      if (await repository.isReferenced(source.id)) {
        throw new CatalogInputError(
          `${source.id} tiene referencias editoriales y no se puede retirar: fusionar en sentido inverso; si ambas las tienen, todavía no se pueden fusionar`,
        );
      }
      const at = stamp();
      const sameAs = (a: Recording, b: Recording) =>
        a.mbid !== undefined && a.mbid.value === b.mbid?.value;
      /** Corregido a mano sobre aprobado, y aprobado sobre lo observado. */
      const rank = <T>(d: Sourced<T> | undefined) =>
        d?.reference?.startsWith('correct:') ? 2 : d?.source === 'editorial' ? 1 : 0;
      const best = <T>(a: Sourced<T> | undefined, b: Sourced<T> | undefined) =>
        b && (!a || rank(b) > rank(a)) ? b : a;
      /** Lo aprobado y corregido en la obra que se retira no se pierde. */
      const combined = (kept: Recording): Recording => {
        const other = source.recordings.find((r) => sameAs(kept, r));
        return {
          ...kept,
          ...optional('album', best(kept.album, other?.album)),
          ...optional('year', best(kept.year, other?.year)),
        };
      };
      // La corrección manda también cuando estaba en la obra que se retira.
      const mbWorkId =
        source.mbWorkId?.source === 'editorial' && target.mbWorkId?.source !== 'editorial'
          ? source.mbWorkId
          : (target.mbWorkId ?? source.mbWorkId);
      const recordings = target.recordings.map(combined);
      const moved = source.cases.flatMap(({ recordingId, ...c }) => {
        if (c.field === 'identity') return [];
        const id = recordingId ?? source.preferredRecordingId;
        const own = source.recordings.find((r) => r.id === id);
        const twin = own && recordings.find((r) => sameAs(r, own));
        const fixedByHand =
          (c.field === 'album' && rank(twin?.album) === 2) ||
          (c.field === 'year' && rank(twin?.year) === 2);
        if (fixedByHand) return [];
        const into = twin?.id ?? id;
        return [into === target.preferredRecordingId ? c : { ...c, recordingId: into }];
      });
      const kept = target.cases.filter((c) => c.field !== 'identity');
      const cases = [...kept, ...unseen(moved, kept)];
      const retitled =
        source.title.reference?.startsWith('correct:') &&
        !target.title.reference?.startsWith('correct:');
      const merged: Work = {
        ...target,
        title: retitled ? source.title : target.title,
        genre:
          target.genre.source !== 'editorial' && source.genre.source === 'editorial'
            ? source.genre
            : target.genre,
        recordings: [
          ...recordings,
          ...source.recordings.filter((r) => !target.recordings.some((t) => sameAs(t, r))),
        ],
        ...optional('mbWorkId', mbWorkId),
        identity: mbWorkId ? 'linked' : 'provisional',
        cases,
        verification: cases.length > 0 ? 'review' : target.verification,
        log: [...target.log, { at, action: 'merged', detail: `recibe ${source.id}: ${reason}` }],
        version: target.version + 1,
      };
      const retired: Work = {
        ...source,
        mergedInto: target.id,
        log: [...source.log, { at, action: 'merged', detail: `hacia ${target.id}: ${reason}` }],
        version: source.version + 1,
      };
      const keys = [
        ...source.artistIds.map((a) => xrefKeys.title(a, source.title.value)),
        ...(source.mbWorkId ? [xrefKeys.work(source.mbWorkId.value)] : []),
        ...source.recordings.flatMap((r) => [
          ...(r.mbid ? [xrefKeys.recording(r.mbid.value)] : []),
          ...r.isrcs.map(xrefKeys.isrc),
        ]),
      ];
      const xrefs: XrefWrite[] = [];
      for (const key of new Set(keys)) {
        if ((await repository.getXref(key)) === source.id) {
          xrefs.push({ key, target: target.id, expected: source.id });
        }
      }
      await repository.commit({ works: [merged, retired], xrefs, retiring: [source.id] });
      return merged;
    },
  };
}
export type CatalogService = ReturnType<typeof createCatalogService>;

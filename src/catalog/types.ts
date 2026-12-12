/** Catálogo musical canónico. No importa nada de Spotify ni del motor editorial. */

export type Confidence = 'high' | 'medium' | 'low';
export type DataSource = 'editorial' | 'musicbrainz' | 'listenbrainz' | 'wikidata' | 'rule';

/** Un dato con su procedencia. */
export interface Sourced<T> {
  value: T;
  source: DataSource;
  /** URL o identificador consultado; en correcciones, la fuente que cita Mati. */
  reference?: string;
  retrievedAt: string;
  confidence: Confidence;
}

export type RecordingType = 'studio' | 'live' | 'remix' | 'other';

export interface ObservedRelease {
  /** Regla de álbum y año sobre los lanzamientos de la grabación elegida. */
  album?: string;
  year?: number;
  releaseGroupMbid?: string;
  /** Fecha del primer sencillo que la publicó, si existe. */
  singleDate?: string;
  /** Primera publicación que registra Wikidata: puede ser la composición u otra edición. */
  wikidataDate?: string;
}

/** Confianza por dimensión; la de los datos es la peor de las cuatro primeras. */
export interface Dimensions {
  work: Confidence;
  recording: Confidence;
  album: Confidence;
  year: Confidence;
  recognition: Confidence;
}

export interface Recording {
  id: string;
  mbid?: Sourced<string>;
  title: string;
  /** Intérprete de esta grabación: un cover comparte obra pero no artista. */
  artistId: string;
  credit: string;
  type: RecordingType;
  isrcs: string[];
  durationMs?: number;
  album?: Sourced<string>;
  year?: Sourced<number>;
  /** Lo que dan las fuentes sobre esta grabación, aunque mande un dato editorial. */
  observed?: ObservedRelease;
}

export interface GenreSignal {
  name: string;
  /** `specific`: de la grabación, obra, canción o álbum. `artist` solo orienta. */
  scope: 'specific' | 'artist';
  source: DataSource;
}

export type GenreClassification = 'accepted' | 'rejected' | 'review';

export interface Recognition {
  /**
   * Escuchas sumadas de las grabaciones del mismo artista con ese título que se encontraron (incluye
   * vivos y remixes; no incluye covers). Ausente = sin dato, no cero.
   */
  listens?: Sourced<number>;
  /** Mayor número de oyentes entre las grabaciones: un piso, no una suma. */
  listenersFloor?: Sourced<number>;
  /** Escuchas de la grabación elegida, sola. */
  recordingListens?: Sourced<number>;
  /** Puesto por título dentro del artista, según la grabación más escuchada de cada título. */
  artistRank?: Sourced<number>;
  wikidataItem?: Sourced<string>;
}

export type CaseKind = 'ambiguous' | 'contradiction' | 'missing';

/** Discrepancia o dato pendiente que necesita a una persona. */
/**
 * `identification`: falta un dato necesario; `discrepancy`: requiere una decisión;
 * `complementary`: queda registrado y no bloquea.
 */
export type CaseCategory = 'identification' | 'discrepancy' | 'complementary';

export interface ReviewCase {
  category: CaseCategory;
  field: string;
  kind: CaseKind;
  message: string;
  values?: string[];
  /** Presente cuando el caso es de la grabación de otro intérprete, no de la preferida. */
  recordingId?: string;
}

export interface WorkLogEntry {
  at: string;
  action: 'created' | 'enriched' | 'corrected' | 'merged';
  detail: string;
}

export interface Work {
  id: string;
  title: Sourced<string>;
  /** El primero es el artista principal. */
  artistIds: string[];
  credit: Sourced<string>;
  mbWorkId?: Sourced<string>;
  identity: 'provisional' | 'linked';
  recordings: Recording[];
  preferredRecordingId: string;
  genreSignals: GenreSignal[];
  genre: Sourced<GenreClassification>;
  recognition: Recognition;
  verification: 'unverified' | 'verified' | 'review';
  confidence: Confidence;
  dimensions?: Dimensions;
  cases: ReviewCase[];
  mergedInto?: string;
  log: WorkLogEntry[];
  version: number;
}

export interface ArtistRelation {
  type: string;
  name: string;
  mbid: string;
}

export interface Artist {
  id: string;
  name: Sourced<string>;
  mbid?: Sourced<string>;
  relations: ArtistRelation[];
  version: number;
}

export const preferredRecording = (work: Work): Recording | undefined =>
  work.recordings.find((recording) => recording.id === work.preferredRecordingId);

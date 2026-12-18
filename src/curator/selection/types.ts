/**
 * Tipos propios de la investigación y selección del curador en sombra. Nada de Spotify: las
 * candidatas salen del conocimiento del modelo y de la discografía del catálogo.
 */
import type { RecognitionLevel } from '../../catalog/recognition.ts';
import type { CandidateAssessment } from '../../editorial/service.ts';
import type { IsoDate } from '../../shared/dates.ts';
import type { CandidateOrigin } from '../types.ts';

/** De dónde salió la candidata (mismo valor que `CandidateOrigin`). */
export type PickOrigin = CandidateOrigin;

/** Una candidata tal como la propone el modelo para una fecha, en su orden de preferencia. */
export interface ModelPick {
  title: string;
  artist: string;
  /** Si la eligió de la lista del catálogo, su id; si no, se resuelve por título y artista. */
  workId?: string;
  /** Valoración editorial del modelo, sin fuente (J-1). */
  artistic: string;
  /** Lo que el modelo declara no saber. */
  uncertainty: string[];
  /** `false`: el modelo no conoce bien la canción y su valoración queda incierta (A-6). */
  knowsSong: boolean;
  /** Exploración fuera del núcleo reconocido (F-7). */
  exploration: boolean;
  /** Efeméride verificada de la ventana que la respalda, si la hay. */
  ephemerisId?: string;
  /** El modelo solo puede pedir E-1 (P1 verificada). E-2 y E-3 no son suyas. */
  exception?: 'E-1';
}

export interface DatePicks {
  date: IsoDate;
  picks: ModelPick[];
}

/** Obra del catálogo ofrecida al modelo: campos cortos, sin escuchas ni puestos. */
export interface CatalogOption {
  workId: string;
  title: string;
  artist: string;
  album?: string;
  year?: number;
  /** Década o «sin dato»: la agrupación por época de la discografía. */
  era: string;
}

/** Señal de reconocimiento leída del catálogo, con su fuente. */
export interface CatalogSignal {
  signal: 'weightInArtist' | 'documented' | 'editorial';
  source: string;
  detail: string;
}

export interface RecognitionSummary {
  /** `sin-dato`: el catálogo no tiene señales; no cuenta en contra (R-5). */
  level: RecognitionLevel | 'sin-dato';
  signals: CatalogSignal[];
}

/** Resultado de buscar la candidata del modelo en el catálogo. */
export type Resolution =
  | { status: 'catalog'; workId: string }
  | { status: 'resolved'; workId: string; failures: string[] }
  | { status: 'unresolved'; reason: string };

/** Alternativa considerada y no elegida, con su motivo. */
export interface Discarded {
  title: string;
  artist: string;
  workId?: string;
  origin: PickOrigin;
  reason: string;
}

export interface Choice {
  workId: string;
  recordingId: string;
  title: string;
  artist: string;
  origin: PickOrigin;
  /** Cómo llegó al catálogo: ya estaba o se resolvió en el ensayo (sin persistir). */
  resolution: 'catalog' | 'resolved';
  rationale: {
    artistic: string;
    recognition: RecognitionSummary;
    uncertainty: string[];
    knowsSong: boolean;
    exploration: boolean;
  };
  ephemerisId?: string;
  exception?: 'E-1';
  /** Evaluación del motor en el plan hipotético (programación vigente más elecciones previas). */
  assessment: CandidateAssessment;
  /** Motivos propios del curador (no del motor) por los que necesita a Mati: A-6, obra sin alta. */
  needsReview: string[];
  /** Fecha fijada, visible o protegida: la propuesta es solo comparación (D-4, D-8, D-11). */
  dateReview?: string;
  /** Avisos de preferencias (F-1, F-2, F-3), concentración o exploración. */
  warnings: string[];
}

/**
 * `blocked`: el motor frenó todas las candidatas resueltas. `empty`: ninguna tiene identidad en el
 * catálogo o el modelo no propuso nada.
 */
export type DateSelectionStatus = 'selected' | 'review' | 'blocked' | 'empty';

export interface DateSelection {
  date: IsoDate;
  status: DateSelectionStatus;
  /** Por qué no hubo elección. */
  reason?: string;
  chosen?: Choice;
  /** Primera candidata frenada por las reglas, cuando ninguna pasa (el curador la frenó). */
  blocked?: { pick: ModelPick; workId: string; assessment: CandidateAssessment };
  alternatives: Discarded[];
}

/** Concentración del bloque (J-4): se señala, no se corrige con cuotas. */
export interface Concentration {
  dimension: 'artist' | 'decade' | 'century' | 'country';
  value: string;
  count: number;
  total: number;
}

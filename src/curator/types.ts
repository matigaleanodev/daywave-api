/**
 * Contratos del curador editorial en modo sombra. El curador propone; nunca aprueba, asigna,
 * publica ni crea extraordinarias. Todo lo que produce queda en la partición `SHADOW#`.
 */
import type { Confidence, DataSource } from '../catalog/types.ts';
import type { IsoDate } from '../shared/dates.ts';

/** Versión de las plantillas que el curador envía al modelo (selección, redacción, verificación). */
export const PROMPT_VERSION = 'curator-prompts-1';
/** Versión del registro `SHADOW`: cambia si cambia la forma de lo guardado. */
export const SHADOW_SCHEMA_VERSION = 1;

/** Cada propuesta guarda con qué reglas, guía, plantillas y modelo se hizo. */
export interface CuratorVersions {
  rules: string;
  guide: string;
  prompt: string;
  model: string;
}

/**
 * Dato verificable con su procedencia. El `id` es el `factRef` que citan los motivos y las notas.
 * Solo sale del catálogo canónico, de efemérides verificadas o de una fuente permitida registrada;
 * nunca de Spotify ni de la memoria del modelo.
 */
export interface Fact {
  id: string;
  /** Qué afirma: `title`, `artist`, `album`, `year`, `genre`, `recognition.*`, `ephemeris`… */
  field: string;
  value: string | number;
  source: DataSource | 'ephemeris';
  reference?: string;
  confidence: Confidence;
}

/** Ficha de una candidata: lo único que la redacción puede afirmar como hecho. */
export interface FactSheet {
  workId: string;
  recordingId: string;
  facts: Fact[];
}

/** `model`: título y artista propuestos por el modelo. `catalog`: discografía del catálogo. */
export type CandidateOrigin = 'model' | 'catalog';

/** Señal de reconocimiento con fuente (nunca Spotify). */
export interface RecognitionSignal {
  kind: 'artist-rank' | 'listens' | 'wikidata' | 'permanence' | 'scene-reference' | 'precedent';
  factRef: string;
}

export interface Rationale {
  /** Valoración editorial propia; no exige fuente. */
  artistic: string;
  recognition: RecognitionSignal[];
  /** `factRef` usados en la justificación. */
  facts: string[];
  /** Lo que el modelo no sabe o no puede afirmar. Vacío si no hay dudas. */
  uncertainty: string[];
  versions: CuratorVersions;
}

/** Candidata investigada para una fecha, ya resuelta contra el catálogo (o marcada sin resolver). */
export interface CuratorCandidate {
  origin: CandidateOrigin;
  title: string;
  artist: string;
  workId?: string;
  recordingId?: string;
  /** Exploración (política §2): menos de dos señales de reconocimiento. */
  exploration: boolean;
  /** Efeméride verificada que la sostiene, si la hay. */
  ephemerisId?: string;
  rationale: Rationale;
  /** El modelo declaró no conocer bien la canción (A-6). */
  unfamiliar: boolean;
}

export type ClaimKind = 'fact' | 'appreciation';

/** Afirmación de una nota: un hecho cita su `factRef`; una apreciación no exige fuente (A-4). */
export interface Claim {
  language: 'es' | 'en';
  text: string;
  kind: ClaimKind;
  factRef?: string;
}

export interface DraftNotes {
  es: string;
  en: string;
  claims: Claim[];
  /** Redacciones hechas (1 o 2: una sola re-redacción ante hallazgos). */
  attempts: number;
  /** La nota cita una efeméride de esa fecha: moverla exige notas nuevas (`Entry.dateBound`). */
  dateBound?: IsoDate;
}

export type FindingKind =
  | 'unknown-fact-ref'
  | 'unsupported-fact'
  | 'undocumented-intent'
  | 'lyrics'
  | 'listening-claim'
  | 'loose-figure'
  | 'format'
  /** A-2: falta la nota en un idioma. */
  | 'missing-language'
  /** A-6: la redacción o la selección declaran no conocer bien la canción. */
  | 'uncertain-appreciation';

export interface NoteFinding {
  kind: FindingKind;
  language?: 'es' | 'en';
  /** Fragmento señalado, recortado. */
  excerpt?: string;
  /** `block`: impide que la nota se apruebe sola. `warn`: solo aviso (cifras sueltas). */
  severity: 'block' | 'warn';
}

export interface NoteVerification {
  findings: NoteFinding[];
  /** `verified`: sin hallazgos que bloqueen. `flagged`: queda para Mati. */
  status: 'verified' | 'flagged';
  /** Confianza en la nota: la más baja entre la ficha usada y la verificación. */
  confidence: Confidence;
}

/** Resultado de las reglas existentes sobre la propuesta para su fecha (dry-run). */
export interface ValidationOutcome {
  rulesVersion: string;
  blocking: { rule: string; code: string; message: string }[];
  review: { rule: string; code: string; message: string }[];
  warnings: { rule: string; code: string; message: string }[];
  /** Casos de uso reutilizados, por ejemplo `propose+assign(dry-run)`. */
  via: string;
}

/**
 * `proposed`: cumple las reglas y sus notas pasaron la verificación; igual espera a Mati (A-7).
 * `needs-review`: revisiones abiertas, notas marcadas, valoración incierta o sin evidencia.
 * `rejected-by-rules`: alguna regla dura la bloquea (no cuenta como violación: el curador la frenó).
 * `failed`: la etapa no pudo completarse (modelo, catálogo); sin propuesta.
 */
export type ProposalStatus = 'proposed' | 'needs-review' | 'rejected-by-rules' | 'failed';

/** Propuesta de una fecha. Se guarda en `SHADOW#<fecha>` / `<runId>`. */
export interface ShadowProposal {
  runId: string;
  date: IsoDate;
  status: ProposalStatus;
  candidate?: CuratorCandidate;
  /** Otras candidatas consideradas y por qué se descartaron (solo títulos y motivos). */
  alternatives: { title: string; artist: string; reason: string }[];
  factSheet?: FactSheet;
  notes?: DraftNotes;
  verification?: NoteVerification;
  validation?: ValidationOutcome;
  /** Lo que estaba programado y aprobado para esa fecha, para comparar (no se toca). */
  scheduled?: { entryId: string; workId: string };
  errors: string[];
  versions: CuratorVersions;
}

export interface ModelUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

/** Métricas de una corrida (la evaluación agregada de 30 días las suma). */
export interface ShadowMetrics {
  dates: number;
  proposed: number;
  needsReview: number;
  rejectedByRules: number;
  failed: number;
  /**
   * Control interno: propuestas con un bloqueo registrado que no quedaron `rejected-by-rules`. Es 0
   * por construcción y no mide al curador. El criterio de activación («cero violaciones duras») sale
   * de la evaluación, que revalida cada propuesta con el motor de reglas de forma independiente.
   */
  hardRuleViolations: number;
  /** Veces que el curador eligió una candidata que las reglas frenaron (`rejected-by-rules`). */
  blockedChoices: number;
  /** Afirmaciones de hecho sin `factRef` válido o marcadas por la verificación. */
  unsupportedClaims: number;
  /** Notas que necesitaron la re-redacción. */
  redrafts: number;
  exploration: number;
  unfamiliar: number;
  withEphemeris: number;
  /** Solo las llamadas de esta ejecución: una corrida reanudada no vuelve a contar lo ya guardado. */
  usage: ModelUsage;
}

/** Corrida del curador. Se guarda en `SHADOW#RUN` / `<runId>`. */
export interface ShadowRun {
  runId: string;
  /** Huella de la entrada (fechas, versiones, contexto): repetir con otra entrada es un conflicto. */
  inputHash: string;
  from: IsoDate;
  to: IsoDate;
  startedAt: string;
  finishedAt: string;
  /** Quién la lanzó: siempre una corrida en sombra, nunca una activación. */
  trigger: 'command';
  versions: CuratorVersions;
  metrics: ShadowMetrics;
  schemaVersion: number;
}

import type { ToleratedReason } from '../links/playback.ts';
/** Modelo editorial. No duplica el catálogo: referencia obras y grabaciones por identificador. */
import type { EphemerisEventAction } from '../ephemeris/model.ts';
import type { IsoDate } from '../shared/dates.ts';

/** Versión de la política que aplican las reglas y sus parámetros. */
export const RULES_VERSION = 'policy-1.2';
export const ARTIST_WINDOW_DAYS = 20;
export const ALBUM_WINDOW_DAYS = 45;
export const RELATED_WINDOW_DAYS = 7;
export const ARTIST_YEARLY_REFERENCE = 6;

export type Actor = 'mati' | 'system';

export interface Notes {
  es?: string;
  en?: string;
}

/** E-1 efeméride P1, E-2 noticia u oportunidad verificada, E-3 decisión de Mati. */
export interface EditorialException {
  kind: 'E-1' | 'E-2' | 'E-3';
  reason: string;
  evidence?: string;
  /**
   * E-1 y E-2: efeméride registrada que la sostiene. El servicio la contrasta con el registro y
   * arma la evidencia desde él; una etiqueta o un texto libre no alcanzan.
   */
  ephemerisId?: string;
}

/** Quién apartó una fecha para efemérides y cuándo. */
export interface Reservation {
  at: string;
  actor: Actor;
  principal?: string;
}

export interface SelectionApproval {
  /** Versión de la propuesta aprobada. */
  revision: number;
  /** Resumen de los datos aprobados; si el catálogo cambia, la aprobación queda vencida. */
  fingerprint: string;
  at: string;
  actor: Actor;
  principal?: string;
  reason: string;
  acceptedReviews: string[];
  rulesVersion: string;
  evaluated: RuleResult[];
}

export interface NotesApproval {
  revision: number;
  hash: string;
  at: string;
  actor: Actor;
  principal?: string;
}

/** Nota en inglés para X: pieza propia, no un recorte de la nota web. */
export interface XNote {
  text: string;
  /** Versión de la nota de X; independiente de la revisión de la entrada. */
  revision: number;
  updatedAt: string;
  actor: Actor;
  principal?: string;
}

export interface XNoteApproval {
  revision: number;
  /** Texto, datos del catálogo, notas web y fecha aprobados: si cambian, queda vencida. */
  hash: string;
  at: string;
  actor: Actor;
  principal?: string;
}

/** Propuesta editorial. Puede existir sin aprobación y sin fecha. */
export interface Entry {
  id: string;
  workId: string;
  recordingId: string;
  state: 'candidate' | 'review' | 'approved' | 'rejected';
  revision: number;
  notes: Notes;
  rationale?: string;
  /** Las notas afirman algo sobre esta fecha: moverla exige notas nuevas. */
  dateBound?: IsoDate;
  date?: IsoDate;
  selection?: SelectionApproval;
  notesApproval?: NotesApproval;
  /** Texto para X. No interviene en la visibilidad pública ni en la proyección. */
  xNote?: XNote;
  xNoteApproval?: XNoteApproval;
  createdAt: string;
}

/** Asignación de una fecha. */
export interface Day {
  date: IsoDate;
  entryId?: string;
  pinned: boolean;
  exception?: EditorialException;
  acceptedReviews: string[];
  /**
   * Reserva por efemérides (estado `reserved`): fecha apartada sin canción. Varias efemérides de
   * la misma fecha comparten una reserva; ninguna se elige sobre otra. Nunca coexiste con
   * `entryId`: asignar una edición la usa o la libera.
   */
  reservedFor?: string[];
  reservation?: Reservation;
  /** Efeméride que usa la edición asignada (con o sin excepción). */
  ephemerisId?: string;
}

export interface Claim {
  date: IsoDate;
  entryId: string;
}

export interface Veto {
  scope: 'work' | 'artist';
  targetId: string;
  active: boolean;
  reason: string;
  createdAt: string;
  revokedAt?: string;
}

/**
 * Identificación propia de una grabación para reproducirla (política de cero persistencia de
 * Spotify): dice que la grabación se puede resolver bajo demanda y con qué objeciones aceptadas.
 * Nunca guarda IDs, URI, URL, portadas, disponibilidad ni respuestas de Spotify.
 */
export interface Link {
  /** `verified`: el resolvedor la encontró sin objeciones; `accepted`: Mati aceptó objeciones. */
  identification: 'verified' | 'accepted';
  /** Objeciones aceptadas por Mati (dato propio); el resolvedor las tolera para esta grabación. */
  tolerate?: ToleratedReason[];
  linkedAt: string;
}

export type EventAction =
  | 'proposed'
  | 'revised'
  | 'approved'
  | 'rejected'
  | 'assigned'
  | 'moved'
  | 'replaced'
  | 'postponed'
  | 'pinned'
  | 'unpinned'
  | 'vetoed'
  | 'veto-revoked'
  | 'linked'
  | 'published'
  | 'withdrawn'
  | 'x-noted'
  | 'x-approved'
  | 'close-configured'
  | 'closed'
  | 'bank-set'
  | 'bank-added'
  | 'bank-removed'
  | 'availability-checked'
  | 'work-created'
  | 'work-corrected'
  | 'work-enriched'
  | 'extra-created'
  | 'reserved'
  | 'reservation-released'
  | EphemerisEventAction;

export interface EditorialEvent {
  id: string;
  at: string;
  actor: Actor;
  /** Principal IAM autenticado si la orden ingresó por la API. */
  principal?: string;
  action: EventAction;
  requestId: string;
  date?: IsoDate;
  entryId?: string;
  workId?: string;
  artistId?: string;
  /** Efeméride involucrada (reserva, uso o excepción). */
  ephemerisId?: string;
  revision?: number;
  reason?: string;
  exception?: EditorialException;
  before?: unknown;
  after?: unknown;
  rulesVersion: string;
}

export type RuleOutcome = 'pass' | 'block' | 'review' | 'warn' | 'excepted';

export interface RuleResult {
  rule: string;
  outcome: RuleOutcome;
  /** Código estable para aceptar una revisión (`--accept`). */
  code: string;
  message: string;
}

export interface Evaluation {
  blocking: RuleResult[];
  review: RuleResult[];
  warnings: RuleResult[];
  exceptionsUsed: EditorialException[];
  evaluated: RuleResult[];
  rulesVersion: string;
}

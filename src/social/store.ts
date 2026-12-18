/**
 * Registro `DIST`: un ítem por edición y canal, con la máquina de estados de X. Las pruebas de
 * prelanzamiento usan otra partición (`DISTPRE`) y nunca tocan el registro oficial.
 */
import type { ProviderDiagnostic } from './provider-diagnostic.ts';
import type { SocialChannel } from './types.ts';

export const DIST_PARTITION = 'DIST';
export const DIST_PRELAUNCH_PARTITION = 'DISTPRE';

export type DistributionScope = 'official' | 'prelaunch';

export const distPartition = (scope: DistributionScope) =>
  scope === 'official' ? DIST_PARTITION : DIST_PRELAUNCH_PARTITION;

export const distSortKey = (key: string, channel: SocialChannel) => `${key}#${channel}`;

export interface DistributionRef {
  scope: DistributionScope;
  /** Clave de edición (`YYYY-MM-DD`, `YYYY-MM-DD#ext_…` o `pre_<id>`). */
  key: string;
  channel: SocialChannel;
}

export type DistributionStatus =
  'POSTING' | 'POSTED' | 'RETRYABLE' | 'UNKNOWN' | 'BLOCKED' | 'DELETED';

export interface DistributionOutcome {
  status: Exclude<DistributionStatus, 'POSTING'>;
  updatedAt: string;
  postId?: string;
  permalink?: string;
  reason?: string;
  httpStatus?: number;
  /** Motivo sanitizado del proveedor (código, subcódigo y mensaje de Meta), si lo informó. */
  diagnostic?: ProviderDiagnostic;
  /** Epoch en segundos desde el que se puede reintentar. */
  retryAt?: number;
}

export type DistributionRecord = Omit<DistributionOutcome, 'status'> & {
  status: DistributionStatus;
  attemptId: string;
  attempts?: number;
  createdAt?: string;
};

export const OUTCOME_FIELDS = [
  'postId',
  'permalink',
  'reason',
  'httpStatus',
  'diagnostic',
  'retryAt',
] as const;

export interface DistributionStore {
  read(ref: DistributionRef): Promise<DistributionRecord | undefined>;
  /**
   * Reserva condicional. Sin `corrected`, solo si no hay registro o es `RETRYABLE` con su
   * `retryAt` vencido. Con `corrected`, solo si sigue siendo ese bloqueo local.
   */
  reserve(
    ref: DistributionRef,
    attemptId: string,
    at: string,
    corrected?: DistributionRecord,
  ): Promise<boolean>;
  /** Cierra la reserva o el estado `expected` si nadie lo cambió. */
  finish(
    ref: DistributionRef,
    expected: Pick<DistributionRecord, 'status' | 'attemptId' | 'updatedAt'>,
    next: DistributionOutcome,
  ): Promise<boolean>;
  /** Registros de una partición, en orden de clave. */
  list(scope: DistributionScope): Promise<(DistributionRecord & { ref: DistributionRef })[]>;
}

/** Prefijos de los bloqueos que pone Daywave (no el proveedor): se reintentan al corregirse. */
export const LOCAL_BLOCK_PREFIXES = ['COMPOSE_', 'EDITION_'] as const;

export const isLocalBlock = (record: DistributionRecord) =>
  record.status === 'BLOCKED' &&
  LOCAL_BLOCK_PREFIXES.some((prefix) => record.reason?.startsWith(prefix));

const id = ({ scope, key, channel }: DistributionRef) =>
  `${distPartition(scope)}\u0000${distSortKey(key, channel)}`;

export class InMemoryDistributionStore implements DistributionStore {
  readonly #items = new Map<string, { ref: DistributionRef; record: DistributionRecord }>();

  read(ref: DistributionRef) {
    return Promise.resolve(structuredClone(this.#items.get(id(ref))?.record));
  }

  reserve(ref: DistributionRef, attemptId: string, at: string, corrected?: DistributionRecord) {
    const current = this.#items.get(id(ref))?.record;
    const allowed = corrected
      ? current?.status === 'BLOCKED' &&
        current.attemptId === corrected.attemptId &&
        current.updatedAt === corrected.updatedAt
      : !current ||
        (current.status === 'RETRYABLE' &&
          (current.retryAt === undefined || current.retryAt <= Math.floor(Date.parse(at) / 1000)));
    if (!allowed) return Promise.resolve(false);
    this.#items.set(id(ref), {
      ref: { ...ref },
      record: {
        status: 'POSTING',
        attemptId,
        updatedAt: at,
        createdAt: current?.createdAt ?? at,
        attempts: (current?.attempts ?? 0) + 1,
      },
    });
    return Promise.resolve(true);
  }

  finish(
    ref: DistributionRef,
    expected: Pick<DistributionRecord, 'status' | 'attemptId' | 'updatedAt'>,
    next: DistributionOutcome,
  ) {
    const entry = this.#items.get(id(ref));
    const current = entry?.record;
    if (
      !entry ||
      current?.status !== expected.status ||
      current.attemptId !== expected.attemptId ||
      current.updatedAt !== expected.updatedAt
    ) {
      return Promise.resolve(false);
    }
    const record: DistributionRecord = {
      status: next.status,
      attemptId: current.attemptId,
      updatedAt: next.updatedAt,
      ...(current.attempts !== undefined && { attempts: current.attempts }),
      ...(current.createdAt !== undefined && { createdAt: current.createdAt }),
    };
    for (const field of OUTCOME_FIELDS) {
      if (next[field] !== undefined) Object.assign(record, { [field]: next[field] });
    }
    entry.record = record;
    return Promise.resolve(true);
  }

  list(scope: DistributionScope) {
    return Promise.resolve(
      [...this.#items.values()]
        .filter((entry) => entry.ref.scope === scope)
        .sort((a, b) => id(a.ref).localeCompare(id(b.ref)))
        .map((entry) => structuredClone({ ...entry.record, ref: entry.ref })),
    );
  }
}

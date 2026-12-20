/**
 * Banco de reserva: siete entradas aprobadas y sin fecha, en orden de uso.
 *
 * Solo entra lo que ya tiene la selección aprobada (por Mati o por la aprobación que rija):
 * el banco nunca aprueba, escribe notas ni toca las entradas. Al reponer usa las mismas reglas que
 * la asignación (evaluación sin fecha); la revalidación para una fecha concreta la hace la
 * asignación misma (`candidatesFor`). Si no hay candidatas suficientes queda corto y se avisa:
 * ninguna regla se relaja para completarlo.
 *
 * `BANK/current` guarda `entryIds` (la verdad, en orden) y `meta` con el motivo de cada alta.
 * La contingencia puede sacar un id en la misma transacción en que lo asigna; la próxima
 * reposición lo registra como usado.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { CatalogRepository } from '../catalog/repository.ts';
import type { Work } from '../catalog/types.ts';
import type { IsoDate } from '../shared/dates.ts';
import { availabilityOf, type LinkWithAvailability } from './availability.ts';
import { approvalsOf, candidateOf, loadSong } from './context.ts';
import { evaluate } from './rules.ts';
import {
  EditorialError,
  REQUEST_ID_PATTERN,
  type Command,
  type EditorialService,
  type Outcome,
} from './service.ts';
import { EditorialConflictError, type EditorialStore } from './store.ts';
import { RULES_VERSION, type Actor, type EditorialEvent, type Entry, type Veto } from './types.ts';
import { UnitOfWork } from './unit-of-work.ts';

export const BANK_SIZE = 7;
export const BANK_KEY = { pk: 'BANK', date: 'current' } as const;

export interface BankMeta {
  addedAt: string;
  actor: Actor;
  reason: string;
}

export interface BankData {
  entryIds: string[];
  meta?: Record<string, BankMeta>;
}

export type BankNeed = 'notas' | 'enlace';

export interface BankMember {
  entryId: string;
  workId?: string;
  addedAt?: string;
  reason?: string;
  /** Lista para cubrir una fecha hoy: notas aprobadas y enlace. */
  ready: boolean;
  needs: BankNeed[];
  /** Si dejó de ser elegible: se retira en la próxima reposición. */
  problem?: string;
}

export interface BankView {
  entryIds: string[];
  members: BankMember[];
  size: number;
  missing: number;
  version: number;
}

export interface BankChange {
  entryId: string;
  reason: string;
}

export interface BankRefresh {
  removed: BankChange[];
  added: BankChange[];
  entryIds: string[];
  missing: number;
}

export interface BankCandidate {
  entryId: string;
  ok: boolean;
  code?: string;
  reason?: string;
}

export interface BankIncident {
  kind: 'bank-short';
  key: 'bank-short';
  level: 'decision';
  missing: number;
  size: number;
}

type Reader = <T>(pk: string, key: string) => Promise<T | undefined>;

const MAX_ATTEMPTS = 6;
const newToken = () => randomBytes(9).toString('base64url');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Por qué una entrada no puede estar en el banco (o `undefined`) y qué le falta para usarse.
 * Las lecturas pasan por `read`: con una unidad de trabajo quedan condicionadas al escribir.
 */
export async function bankEligibility(
  read: Reader,
  catalog: CatalogRepository,
  entryId: string,
): Promise<{ problem?: string; needs: BankNeed[]; workId?: string }> {
  const entry = await read<Entry>('ENTRY', entryId);
  if (!entry) return { problem: 'entrada-inexistente', needs: [] };
  const workId = entry.workId;
  if (entry.date) return { problem: `usada:${entry.date}`, needs: [], workId };
  if (entry.dateBound) return { problem: 'notas-atadas-a-fecha', needs: [], workId };
  const work = await read<Work>('WORK', entry.workId);
  const song = work && !work.mergedInto && (await loadSong(catalog, work, entry.recordingId));
  if (!song) return { problem: 'datos-del-catalogo', needs: [], workId };
  const vetoes = await Promise.all([
    read<Veto>('VETO', `work#${song.work.id}`),
    read<Veto>('VETO', `artist#${song.recording.artistId}`),
  ]);
  const approvals = approvalsOf(entry, song, vetoes);
  if (approvals.status === 'vetoed') return { problem: 'veto', needs: [], workId };
  if (approvals.status === 'rejected') return { problem: 'rechazada', needs: [], workId };
  if (!approvals.selection) {
    return {
      problem: approvals.status === 'stale' ? 'seleccion-vencida' : 'sin-aprobar',
      needs: [],
      workId,
    };
  }
  const evaluation = evaluate({
    candidate: candidateOf(song, entry),
    vetoed: {},
    actor: 'system',
    accepted: entry.selection?.acceptedReviews ?? [],
  });
  if (evaluation.blocking.length > 0) {
    return {
      problem: `regla:${evaluation.blocking.map((r) => r.code).join(',')}`,
      needs: [],
      workId,
    };
  }
  if (evaluation.review.length > 0) {
    return {
      problem: `revision:${evaluation.review.map((r) => r.code).join(',')}`,
      needs: [],
      workId,
    };
  }
  const link = await read<LinkWithAvailability>('LINK', `spotify#${entry.recordingId}`);
  if (availabilityOf(link, entry.recordingId) === 'unavailable')
    return { problem: 'no-disponible', needs: [], workId };
  const needs: BankNeed[] = [];
  if (!approvals.notes) needs.push('notas');
  if (!link) needs.push('enlace');
  return { needs, workId };
}

const canonical = (value: unknown) =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  );

export function createBankService({
  store,
  catalog,
  now = () => new Date(),
  newId = newToken,
}: {
  store: EditorialStore;
  catalog: CatalogRepository;
  now?: () => Date;
  newId?: () => string;
}) {
  const fail = (
    code: 'INVALID' | 'RULE_VIOLATION' | 'NOT_FOUND' | 'VERSION_CONFLICT',
    message: string,
  ): never => {
    throw new EditorialError(code, message);
  };
  const direct: Reader = async <T>(pk: string, key: string) =>
    (await store.get(pk, key))?.data as T | undefined;

  interface Tx {
    uow: UnitOfWork;
    actor: Actor;
    event(
      action: 'bank-added' | 'bank-removed' | 'bank-set',
      change: { entryId?: string; reason: string },
      extra?: Pick<EditorialEvent, 'before' | 'after'>,
    ): void;
  }

  /** Orden idempotente: mismo `requestId` devuelve el resultado guardado; reintenta conflictos. */
  async function execute<T>(
    name: string,
    payload: unknown,
    command: Command,
    body: (tx: Tx) => Promise<{ data: T; warnings?: string[] }>,
  ): Promise<Outcome<T>> {
    const {
      requestId = `req_${newId()}`,
      actor = 'mati',
      principal,
      reason,
      dryRun = false,
    } = command;
    if (!REQUEST_ID_PATTERN.test(requestId)) fail('INVALID', 'requestId no válido');
    const fingerprint = createHash('sha256')
      .update(canonical([name, payload, actor, reason ?? null, ...(principal ? [principal] : [])]))
      .digest('hex');
    let conflict: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const uow = new UnitOfWork(store);
      const previous = await uow.get<{
        fingerprint: string;
        result: { data: T; warnings?: string[]; eventId?: string };
      }>('REQ', requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) {
          throw new EditorialError(
            'REQUEST_REUSED',
            `requestId ${requestId} ya se usó con otra orden`,
          );
        }
        const { warnings = [], ...result } = previous.result;
        return { ...result, warnings, requestId, dryRun: false, replayed: true };
      }
      const at = now().toISOString();
      const events: EditorialEvent[] = [];
      const result = await body({
        uow,
        actor,
        event: (action, { entryId, reason: why }, extra = {}) =>
          events.push({
            id: `evt_${newId()}`,
            at,
            actor,
            ...(principal && { principal }),
            action,
            requestId,
            ...(entryId && { entryId }),
            reason: why,
            ...extra,
            rulesVersion: RULES_VERSION,
          }),
      });
      const persisted = { ...result, ...(!dryRun && events[0] && { eventId: events[0].id }) };
      const outcome = {
        ...persisted,
        warnings: result.warnings ?? [],
        requestId,
        dryRun,
        replayed: false,
      };
      if (dryRun) return outcome;
      for (const event of events) {
        await uow.put(`EVENT#${at.slice(0, 4)}`, `${event.at}#${event.id}`, event);
      }
      await uow.put('REQ', requestId, { fingerprint, result: persisted, at });
      try {
        await store.transact(uow.writes());
        return outcome;
      } catch (error) {
        if (!(error instanceof EditorialConflictError)) throw error;
        conflict = error;
        await sleep(5 * (attempt + 1) + Math.random() * 10);
      }
    }
    throw new EditorialError(
      'VERSION_CONFLICT',
      `Otra escritura se adelantó (${conflict instanceof Error ? conflict.message : 'contención'})`,
    );
  }

  const readBank = async (read: Reader): Promise<BankData> =>
    (await read<BankData>(BANK_KEY.pk, BANK_KEY.date)) ?? { entryIds: [] };

  /** Aprobadas sin fecha fuera del banco, de la aprobada hace más tiempo a la más reciente. */
  async function candidates(excluded: Set<string>) {
    return (await store.list('ENTRY'))
      .map((i) => i.data as Entry)
      .filter(
        (e) =>
          !excluded.has(e.id) &&
          !e.date &&
          !e.dateBound &&
          e.state !== 'rejected' &&
          e.selection !== undefined,
      )
      .sort(
        (a, b) =>
          a.selection!.at.localeCompare(b.selection!.at) ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.id.localeCompare(b.id),
      );
  }

  async function viewOf(data: BankData, version: number, read: Reader): Promise<BankView> {
    const members: BankMember[] = [];
    for (const entryId of data.entryIds) {
      const { problem, needs, workId } = await bankEligibility(read, catalog, entryId);
      const meta = data.meta?.[entryId];
      members.push({
        entryId,
        ...(workId && { workId }),
        ...(meta && { addedAt: meta.addedAt, reason: meta.reason }),
        ready: !problem && needs.length === 0,
        needs,
        ...(problem && { problem }),
      });
    }
    return {
      entryIds: data.entryIds,
      members,
      size: BANK_SIZE,
      missing: Math.max(0, BANK_SIZE - data.entryIds.length),
      version,
    };
  }

  async function view(proposed?: string[]): Promise<BankView> {
    const item = await store.get(BANK_KEY.pk, BANK_KEY.date);
    const stored = (item?.data as BankData | undefined) ?? { entryIds: [] };
    return viewOf(
      proposed ? { ...stored, entryIds: proposed } : stored,
      item?.version ?? 0,
      direct,
    );
  }

  const service = {
    bank: () => view(),

    /** Mati fija el banco completo y su orden. Cada entrada debe ser elegible. */
    async setBank(
      entryIds: string[],
      command: Command = {},
      expectedVersion?: number,
    ): Promise<Outcome<BankView>> {
      if (!Array.isArray(entryIds) || entryIds.some((id) => typeof id !== 'string' || !id)) {
        fail('INVALID', 'entryIds debe ser una lista de identificadores');
      }
      if (new Set(entryIds).size !== entryIds.length) fail('INVALID', 'Hay entradas repetidas');
      if (entryIds.length > BANK_SIZE) fail('INVALID', `El banco tiene ${BANK_SIZE} lugares`);
      const outcome = await execute<BankView | null>(
        'bank-set',
        { entryIds, expectedVersion },
        command,
        async (tx) => {
          if (tx.actor !== 'mati') fail('RULE_VIOLATION', 'Fijar el banco requiere a Mati');
          const read: Reader = (pk, key) => tx.uow.get(pk, key);
          const item = await tx.uow.getRaw(BANK_KEY.pk, BANK_KEY.date);
          const version = item?.version ?? 0;
          if (expectedVersion !== undefined && expectedVersion !== version) {
            fail(
              'VERSION_CONFLICT',
              `El banco está en la versión ${version}, no ${expectedVersion}`,
            );
          }
          const current = await readBank(read);
          const works = new Set<string>();
          const problems: string[] = [];
          for (const id of entryIds) {
            const { problem, workId } = await bankEligibility(read, catalog, id);
            if (problem) problems.push(`${id}: ${problem}`);
            if (workId && works.has(workId)) problems.push(`${id}: obra repetida (${workId})`);
            if (workId) works.add(workId);
          }
          if (problems.length > 0) fail('RULE_VIOLATION', `No elegibles: ${problems.join('; ')}`);
          const at = now().toISOString();
          const why = command.reason?.trim() || 'elegida por Mati';
          const meta: Record<string, BankMeta> = {};
          tx.event(
            'bank-set',
            { reason: why },
            {
              before: { entryIds: current.entryIds },
              after: { entryIds },
            },
          );
          for (const id of entryIds) {
            const kept = current.entryIds.includes(id) ? current.meta?.[id] : undefined;
            meta[id] = kept ?? { addedAt: at, actor: tx.actor, reason: why };
            if (!kept) tx.event('bank-added', { entryId: id, reason: why });
          }
          for (const id of current.entryIds.filter((i) => !entryIds.includes(i))) {
            tx.event('bank-removed', { entryId: id, reason: 'retirada por Mati' });
          }
          const next = { entryIds, meta };
          await tx.uow.put(BANK_KEY.pk, BANK_KEY.date, next);
          return { data: await viewOf(next, command.dryRun ? version : version + 1, read) };
        },
      );
      // Las órdenes anteriores a la vista persistida no guardaban más que el resultado vacío.
      return { ...outcome, data: outcome.data ?? (await view(entryIds)) };
    },

    /**
     * Retira lo que dejó de ser elegible (con motivo) y repone hasta siete con aprobadas
     * elegibles. Idempotente por `requestId`: el tick lo llama con uno por hora.
     */
    async refresh(command: Command = {}): Promise<Outcome<BankRefresh>> {
      return execute<BankRefresh>(
        'bank-refresh',
        {},
        { actor: 'system', ...command },
        async (tx) => {
          const read: Reader = (pk, key) => tx.uow.get(pk, key);
          const current = await readBank(read);
          const removed: BankChange[] = [];
          const kept: string[] = [];
          const meta: Record<string, BankMeta> = {};
          const works = new Set<string>();
          // Lo que otra orden sacó del banco (la contingencia, al asignarlo): queda registrado.
          const taken = Object.keys(current.meta ?? {}).filter(
            (id) => !current.entryIds.includes(id),
          );
          for (const id of taken) {
            const date = (await read<Entry>('ENTRY', id))?.date;
            removed.push({ entryId: id, reason: date ? `usada:${date}` : 'quitada-del-banco' });
          }
          for (const id of current.entryIds) {
            const { problem, workId } = await bankEligibility(read, catalog, id);
            const duplicate = workId !== undefined && works.has(workId);
            if (problem || duplicate) {
              removed.push({ entryId: id, reason: problem ?? 'obra-repetida' });
              continue;
            }
            if (workId) works.add(workId);
            kept.push(id);
            const previous = current.meta?.[id];
            if (previous) meta[id] = previous;
          }
          const added: BankChange[] = [];
          const at = now().toISOString();
          if (kept.length < BANK_SIZE) {
            for (const entry of await candidates(
              new Set([...kept, ...current.entryIds, ...taken]),
            )) {
              if (kept.length >= BANK_SIZE) break;
              if (works.has(entry.workId)) continue;
              // Primero sin condicionar (barato); solo lo elegido se relee dentro de la orden.
              if ((await bankEligibility(direct, catalog, entry.id)).problem) continue;
              if ((await bankEligibility(read, catalog, entry.id)).problem) continue;
              const reason = `reposición: aprobada el ${entry.selection!.at.slice(0, 10)}`;
              kept.push(entry.id);
              works.add(entry.workId);
              meta[entry.id] = { addedAt: at, actor: tx.actor, reason };
              added.push({ entryId: entry.id, reason });
            }
          }
          for (const change of removed) tx.event('bank-removed', change);
          for (const change of added) tx.event('bank-added', change);
          const changed = removed.length > 0 || added.length > 0;
          if (changed) await tx.uow.put(BANK_KEY.pk, BANK_KEY.date, { entryIds: kept, meta });
          const missing = BANK_SIZE - kept.length;
          return {
            data: { removed, added, entryIds: kept, missing },
            warnings:
              missing > 0
                ? [`El banco tiene ${kept.length} de ${BANK_SIZE}: faltan aprobadas elegibles`]
                : [],
          };
        },
      );
    },

    /**
     * Revalida el banco, en orden, para una fecha: ensaya la asignación real (sin escribir), así
     * las reglas son exactamente las de asignar. Devuelve la primera apta y por qué fallan las otras.
     */
    async candidatesFor(
      date: IsoDate,
      { service: editorial, actor = 'system' }: { service: EditorialService; actor?: Actor },
    ): Promise<BankCandidate[]> {
      const { entryIds } = await readBank(direct);
      const result: BankCandidate[] = [];
      for (const entryId of entryIds) {
        try {
          await editorial.assign(date, entryId, { replace: true }, { dryRun: true, actor });
          result.push({ entryId, ok: true });
        } catch (error) {
          if (!(error instanceof EditorialError)) throw error;
          result.push({ entryId, ok: false, code: error.code, reason: error.message });
        }
      }
      return result;
    },

    incidentsOf(refresh: BankRefresh): BankIncident[] {
      return refresh.missing > 0
        ? [
            {
              kind: 'bank-short',
              key: 'bank-short',
              level: 'decision',
              missing: refresh.missing,
              size: BANK_SIZE,
            },
          ]
        : [];
    },
  };
  return service;
}

export type BankService = ReturnType<typeof createBankService>;

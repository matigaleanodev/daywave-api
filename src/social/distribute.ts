/**
 * Publicación de una edición en un canal. Reserva condicional antes de enviar; un resultado
 * ambiguo queda `UNKNOWN` y se reconcilia (`reconcile.ts`), nunca se reenvía.
 */
import { randomUUID } from 'node:crypto';
import {
  isLocalBlock,
  type DistributionOutcome,
  type DistributionRecord,
  type DistributionRef,
  type DistributionScope,
  type DistributionStore,
} from './store.ts';
import {
  SocialRequestError,
  type SocialChannel,
  type SocialChannelClient,
  type SocialComposer,
  type SocialEdition,
  type SocialPost,
} from './types.ts';

/**
 * Plazo para empezar el paso que hace visible la publicación. Queda muy por debajo de la espera
 * mínima para reconciliar, así una reserva viva nunca se confunde con una abandonada.
 */
export const RESERVATION_MS = 2 * 60_000;

export interface ChannelDependencies {
  now(): Date;
  store: DistributionStore;
  composer: SocialComposer;
}

export type ChannelResult =
  | ({ key: string; channel: SocialChannel } & DistributionRecord)
  | { key: string; channel: SocialChannel; status: 'RESERVED' | 'STATE_CHANGED' | 'NOT_FOUND' };

type Draft = { ok: true; post: SocialPost } | { ok: false; reason: string };

async function draftFor(
  composer: SocialComposer,
  edition: SocialEdition,
  channel: SocialChannel,
): Promise<Draft> {
  const composed = await composer.compose(edition, channel);
  if (!composed.ok) return { ok: false, reason: `COMPOSE_${composed.reason}` };
  if (!composed.post.text.includes(edition.permalink)) {
    return { ok: false, reason: 'COMPOSE_MISSING_PERMALINK' };
  }
  if (edition.prelaunch && !composed.post.text.includes(edition.prelaunch.label)) {
    return { ok: false, reason: 'COMPOSE_MISSING_PRELAUNCH_LABEL' };
  }
  if (!composed.post.image.url.startsWith('https://')) {
    return { ok: false, reason: 'COMPOSE_IMAGE_NOT_HTTPS' };
  }
  return composed;
}

function outcomeOf(error: SocialRequestError): Omit<DistributionOutcome, 'updatedAt'> {
  const status =
    error.reason === 'AMBIGUOUS' && !error.beforeWrite
      ? 'UNKNOWN'
      : error.reason === 'REJECTED'
        ? 'BLOCKED'
        : 'RETRYABLE';
  return {
    status,
    reason: error.reason,
    ...(error.status !== undefined && { httpStatus: error.status }),
    ...(error.diagnostic !== undefined && { diagnostic: error.diagnostic }),
    ...(status === 'RETRYABLE' && error.retryAt !== undefined && { retryAt: error.retryAt }),
  };
}

/** Cierra la reserva y devuelve el estado final o `STATE_CHANGED`. */
async function settle(
  deps: Pick<ChannelDependencies, 'now' | 'store'>,
  ref: DistributionRef,
  reservation: Pick<DistributionRecord, 'attemptId' | 'updatedAt'>,
  outcome: Omit<DistributionOutcome, 'updatedAt'>,
): Promise<ChannelResult> {
  const next = { ...outcome, updatedAt: deps.now().toISOString() };
  const base = { key: ref.key, channel: ref.channel };
  if (!(await deps.store.finish(ref, { status: 'POSTING', ...reservation }, next))) {
    return { ...base, status: 'STATE_CHANGED' };
  }
  return { ...base, ...((await deps.store.read(ref)) ?? { ...next, ...reservation }) };
}

/** Puede intentarse ahora: sin registro, reintentable vencido o bloqueo local corregible. */
function attemptable(current: DistributionRecord | undefined, now: Date) {
  if (!current) return true;
  if (isLocalBlock(current)) return true;
  return current.status === 'RETRYABLE' && (current.retryAt ?? 0) * 1000 <= now.getTime();
}

/**
 * Registra un bloqueo local (edición incompleta, texto inválido) sin llamar al proveedor. Si ya
 * había un bloqueo local con el mismo motivo no escribe nada.
 */
export async function blockChannel(
  deps: Pick<ChannelDependencies, 'now' | 'store'>,
  ref: DistributionRef,
  reason: string,
): Promise<ChannelResult> {
  const current = await deps.store.read(ref);
  const base = { key: ref.key, channel: ref.channel };
  if (current && (!attemptable(current, deps.now()) || current.reason === reason)) {
    return { ...base, ...current };
  }
  const attemptId = randomUUID();
  const at = deps.now().toISOString();
  const corrected = current && isLocalBlock(current) ? current : undefined;
  if (!(await deps.store.reserve(ref, attemptId, at, corrected))) {
    return { ...base, status: 'RESERVED' };
  }
  return settle(deps, ref, { attemptId, updatedAt: at }, { status: 'BLOCKED', reason });
}

export async function publishToChannel(
  deps: ChannelDependencies,
  client: SocialChannelClient,
  edition: SocialEdition,
  scope: DistributionScope,
  cutoff = Infinity,
): Promise<ChannelResult> {
  const ref: DistributionRef = { scope, key: edition.key, channel: client.channel };
  const base = { key: ref.key, channel: ref.channel };
  const current = await deps.store.read(ref);
  if (current && !attemptable(current, deps.now())) return { ...base, ...current };

  if (deps.now().getTime() >= cutoff) return { ...base, status: 'NOT_FOUND' };
  const draft = await draftFor(deps.composer, edition, client.channel);
  if (!draft.ok) return blockChannel(deps, ref, draft.reason);

  const attemptId = randomUUID();
  const at = deps.now().toISOString();
  if (Date.parse(at) >= cutoff) return { ...base, status: 'NOT_FOUND' };
  const corrected = current && isLocalBlock(current) ? current : undefined;
  if (!(await deps.store.reserve(ref, attemptId, at, corrected))) {
    return { ...base, status: 'RESERVED' };
  }

  let outcome: Omit<DistributionOutcome, 'updatedAt'>;
  try {
    const published = await client.publish(draft.post, {
      deadline: Math.min(Date.parse(at) + RESERVATION_MS, cutoff),
    });
    outcome = {
      status: 'POSTED',
      postId: published.postId,
      ...(published.permalink !== undefined && { permalink: published.permalink }),
    };
  } catch (error) {
    // Un error desconocido deja la reserva en POSTING: la reconciliación decide después.
    if (!(error instanceof SocialRequestError)) throw error;
    outcome = outcomeOf(error);
  }
  return settle(deps, ref, { attemptId, updatedAt: at }, outcome);
}

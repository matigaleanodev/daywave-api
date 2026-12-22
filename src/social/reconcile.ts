/**
 * Reconciliación de un canal: decide si una reserva abandonada (`POSTING`) o un resultado ambiguo
 * (`UNKNOWN`) quedó publicado, buscando entre las publicaciones propias por el enlace permanente.
 */
import type { ChannelDependencies, ChannelResult } from './distribute.ts';
import { legacyPermalink } from './edition.ts';
import type { ProviderDiagnostic } from './provider-diagnostic.ts';
import type { DistributionRef, DistributionScope } from './store.ts';
import { SocialRequestError, type SocialChannelClient, type SocialEdition } from './types.ts';

/** Espera mínima antes de buscar: mucho más que el plazo de la reserva. */
export const RECONCILE_WAIT_MS = 15 * 60_000;
/** Margen hacia atrás de la búsqueda, por diferencias de reloj con el proveedor. */
const SEARCH_MARGIN_MS = 10 * 60_000;

export type ReconcileResult = ChannelResult & {
  reconcileError?: string;
  reconcileDiagnostic?: ProviderDiagnostic;
};

export async function reconcileChannel(
  deps: Pick<ChannelDependencies, 'now' | 'store'>,
  client: Pick<SocialChannelClient, 'channel' | 'findPublished'>,
  edition: Pick<SocialEdition, 'key' | 'permalink'>,
  scope: DistributionScope,
): Promise<ReconcileResult> {
  const ref: DistributionRef = { scope, key: edition.key, channel: client.channel };
  const base = { key: ref.key, channel: ref.channel };
  const current = await deps.store.read(ref);
  if (!current) return { ...base, status: 'NOT_FOUND' };
  if (current.status !== 'POSTING' && current.status !== 'UNKNOWN') return { ...base, ...current };
  if (deps.now().getTime() - Date.parse(current.updatedAt) < RECONCILE_WAIT_MS) {
    return { ...base, ...current };
  }

  const firstAttempt = Date.parse(current.createdAt ?? current.updatedAt);
  const since = new Date(firstAttempt - SEARCH_MARGIN_MS).toISOString();
  // Una reserva anterior al cambio de dominio pudo publicarse con el enlace del dominio anterior.
  const legacy = legacyPermalink(edition.permalink);
  let found;
  try {
    found = await client.findPublished(edition.permalink, since);
    if (!found && legacy) found = await client.findPublished(legacy, since);
  } catch (error) {
    if (!(error instanceof SocialRequestError)) throw error;
    return {
      ...base,
      ...current,
      reconcileError: error.reason,
      ...(error.diagnostic !== undefined && { reconcileDiagnostic: error.diagnostic }),
    };
  }

  const next = {
    updatedAt: deps.now().toISOString(),
    ...(found
      ? {
          status: 'POSTED' as const,
          postId: found.postId,
          ...(found.permalink !== undefined && { permalink: found.permalink }),
        }
      : { status: 'RETRYABLE' as const, reason: 'RECONCILED_ABSENT' }),
  };
  if (!(await deps.store.finish(ref, current, next))) return { ...base, status: 'STATE_CHANGED' };
  return { ...base, ...((await deps.store.read(ref)) ?? { ...current, ...next }) };
}

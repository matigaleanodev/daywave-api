/**
 * Corrida de distribución: para cada edición pendiente y cada canal habilitado, reconcilia lo
 * ambiguo y después publica lo que corresponda. Cada par edición-canal se aísla: un fallo se
 * informa como `FAILED` y no frena a los demás ni toca la publicación web.
 */
import {
  blockChannel,
  publishToChannel,
  type ChannelDependencies,
  type ChannelResult,
} from './distribute.ts';
import { extraPlaylistCutoff } from '../editorial/extra.ts';
import { dueEditions, type EditionSources } from './edition.ts';
import { reconcileChannel } from './reconcile.ts';
import type { DistributionScope } from './store.ts';
import type { SocialChannel, SocialChannelClient, SocialEdition } from './types.ts';

export type RunResult =
  | (ChannelResult & { reconcileError?: string })
  | { key: string; channel: SocialChannel; status: 'FAILED'; error: string };

export interface RunDependencies extends ChannelDependencies, EditionSources {
  /** Solo los canales habilitados, en el orden en que se publican. */
  clients: SocialChannelClient[];
}

/** Reconcilia si hace falta y después intenta publicar; ambos pasos son no-op si no corresponden. */
export async function deliver(
  deps: ChannelDependencies,
  client: SocialChannelClient,
  edition: SocialEdition,
  scope: DistributionScope,
  cutoff?: number,
): Promise<RunResult> {
  const reconciled = await reconcileChannel(deps, client, edition, scope);
  if (reconciled.status === 'POSTING' || reconciled.status === 'UNKNOWN') return reconciled;
  return publishToChannel(deps, client, edition, scope, cutoff);
}

export async function distributeDue(deps: RunDependencies): Promise<RunResult[]> {
  const due = await dueEditions(deps, deps.now());
  const results: RunResult[] = [];
  for (const item of due) {
    for (const client of deps.clients) {
      try {
        results.push(
          item.ok
            ? await deliver(
                deps,
                client,
                item.edition,
                'official',
                Date.parse(extraPlaylistCutoff(item.edition.editionDate)),
              )
            : await blockChannel(
                deps,
                { scope: 'official', key: item.key, channel: client.channel },
                item.reason,
              ),
        );
      } catch (error) {
        results.push({
          key: item.key,
          channel: client.channel,
          status: 'FAILED',
          error: error instanceof Error ? error.name : 'Unknown',
        });
      }
    }
  }
  return results;
}

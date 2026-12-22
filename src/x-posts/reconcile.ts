import { getEditorialDate, isIsoDate, type IsoDate } from '../shared/dates.ts';
import { isPublishedDate } from '../tracks/publication.ts';
import { xEditionUrl, xLegacyEditionUrl } from './post-text.ts';
import type { XPostStore } from './publish.ts';
import type { createXClient } from './x-client.ts';

const WAIT_MS = 15 * 60_000;

export async function reconcileXEdition(
  deps: {
    now(): Date;
    store: XPostStore;
    client: Pick<ReturnType<typeof createXClient>, 'ownPosts'>;
  },
  date: IsoDate,
) {
  const now = deps.now();
  if (!isIsoDate(date) || !isPublishedDate(date, getEditorialDate(now))) {
    return { date, status: 'UNPUBLISHED_DATE' } as const;
  }
  const current = await deps.store.read(date);
  if (!current) return { date, status: 'NOT_FOUND' } as const;
  if (current.status !== 'POSTING' && current.status !== 'UNKNOWN') return { date, ...current };

  // Evita reconciliar una reserva mientras todavía puede estar enviando el POST.
  if (now.getTime() - Date.parse(current.updatedAt) < WAIT_MS) return { date, ...current };

  const seenTokens = new Set<string>();
  let token: string | undefined;
  let postId: string | undefined;
  const startTime = `${date}T00:00:00Z`;
  const endTime = new Date(now.getTime() - 10_000).toISOString();
  const editions = [xEditionUrl(date), xLegacyEditionUrl(date)];
  do {
    const page = await deps.client.ownPosts(startTime, endTime, token);
    const matched = page.posts.find((post) =>
      post.entities?.urls?.some((url) => editions.includes(url.expanded_url ?? '')),
    );
    if (matched) {
      if (!/^\d+$/.test(matched.id)) throw new Error('X returned an invalid post ID');
      postId = matched.id;
      break;
    }
    token = page.nextToken;
    if (token) {
      if (seenTokens.has(token)) throw new Error('X returned a repeated pagination token');
      seenTokens.add(token);
    }
  } while (token);

  const updatedAt = deps.now().toISOString();
  const next = postId
    ? { status: 'POSTED' as const, postId, updatedAt }
    : { status: 'RETRYABLE' as const, reason: 'RECONCILED_ABSENT', updatedAt };
  if (!(await deps.store.finish(date, current, next))) {
    return { date, status: 'STATE_CHANGED' } as const;
  }
  return { date, ...next };
}

import { MetaRequestError, type GraphClient } from './graph.ts';

export type MetaReconcileResult =
  | { status: 'ABSENT' }
  | { status: 'PUBLISHED'; postId: string; permalink?: string; duplicates?: string[] };

const MAX_PAGES = 40;
const MIN_MARKER_CHARS = 12;

/** El marcador identifica una edición dentro del texto: uno corto podría coincidir con otra. */
export function assertMarker(marker: string) {
  if (marker.trim().length < MIN_MARKER_CHARS) {
    throw new Error(`Reconcile marker must have at least ${MIN_MARKER_CHARS} characters`);
  }
}

/**
 * Recorre las publicaciones propias de un perfil entre `since` y `until` (paginación por tiempo
 * de Graph, solo siguiendo `paging.next` del mismo recurso) y devuelve la primera que contenga el
 * marcador, más las demás como duplicados.
 */
export async function findByMarker(
  graph: GraphClient,
  path: string,
  input: {
    fields: string;
    text: 'caption' | 'message';
    link: 'permalink' | 'permalink_url';
    since: Date;
    until?: Date;
    marker: string;
  },
): Promise<MetaReconcileResult> {
  assertMarker(input.marker);
  const since = Math.floor(input.since.getTime() / 1000);
  const until = Math.ceil((input.until?.getTime() ?? graph.now()) / 1000);
  if (!Number.isFinite(since) || !Number.isFinite(until) || since > until) {
    throw new Error('Invalid reconcile time window');
  }
  const matches: { id: string; time: number; permalink?: string }[] = [];
  const seen = new Set<string>();
  let body = await graph.get(path, {
    fields: input.fields,
    since: String(since),
    until: String(until),
    limit: '50',
  });
  for (let page = 0; ; page += 1) {
    if (!Array.isArray(body.data)) {
      throw new MetaRequestError('AMBIGUOUS', true, { operation: `GET ${path} reconcile` });
    }
    for (const raw of body.data as Record<string, unknown>[]) {
      const text = raw?.[input.text];
      if (typeof raw?.id !== 'string' || (text !== undefined && typeof text !== 'string')) {
        throw new MetaRequestError('AMBIGUOUS', true, { operation: `GET ${path} reconcile` });
      }
      if (!text?.split(/\s+/u).includes(input.marker)) continue;
      const time = Date.parse(String(raw.timestamp ?? raw.created_time).replace(/\+0000$/, 'Z'));
      const link = raw[input.link];
      matches.push({
        id: raw.id,
        time: Number.isFinite(time) ? time : Infinity,
        ...(typeof link === 'string' && link.startsWith('https://') && { permalink: link }),
      });
    }
    const paging = body.paging as { next?: unknown; cursors?: { after?: unknown } } | undefined;
    if (typeof paging?.next !== 'string') break;
    const cursor = String(paging.cursors?.after ?? paging.next);
    if (seen.has(cursor) || page + 1 >= MAX_PAGES) {
      throw new MetaRequestError('AMBIGUOUS', true, { operation: `GET ${path} reconcile` });
    }
    seen.add(cursor);
    body = await graph.getNext(paging.next, path);
  }
  if (matches.length === 0) return { status: 'ABSENT' };
  matches.sort((a, b) => a.time - b.time);
  const [first, ...rest] = matches;
  return {
    status: 'PUBLISHED',
    postId: first!.id,
    ...(first!.permalink && { permalink: first!.permalink }),
    ...(rest.length > 0 && { duplicates: rest.map((item) => item.id) }),
  };
}

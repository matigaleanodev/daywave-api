import {
  SocialRequestError,
  type PublishedSocialPost,
  type SocialChannelClient,
  type SocialFailure,
  type SocialPost,
} from '../types.ts';
import { createFacebookPageClient } from './facebook-client.ts';
import { toProviderDiagnostic } from '../provider-diagnostic.ts';
import { MetaRequestError, type GraphClient } from './graph.ts';
import { createInstagramClient, type MetaImagePost } from './instagram-client.ts';
import type { MetaReconcileResult } from './reconcile.ts';

/**
 * Adaptadores de Instagram y de la página de Facebook al puerto `SocialChannelClient`. Traducen
 * las fallas de Graph al contrato de distribución sin perder la certeza de `beforeWrite`.
 */

/** Meta no pudo descargar la imagen a tiempo: otra URL o un rato después puede funcionar. */
const FETCH_FAILURES = new Set([2207003, 2207052]);

function toSocialError(error: unknown, now: () => number): never {
  if (!(error instanceof MetaRequestError)) throw error;
  const map: Record<MetaRequestError['reason'], SocialFailure> = {
    AUTH: 'AUTH',
    RATE_LIMIT: 'RATE_LIMIT',
    PUBLISH_LIMIT: 'RATE_LIMIT',
    TRANSIENT: 'UNAVAILABLE',
    MEDIA:
      error.code === 9004 || (error.subcode && FETCH_FAILURES.has(error.subcode)) || !error.code
        ? 'UNAVAILABLE'
        : 'REJECTED',
    RESTRICTED: 'REJECTED',
    DUPLICATE: 'AMBIGUOUS',
    REJECTED: 'REJECTED',
    DEADLINE: 'RESERVATION_EXPIRED',
    AMBIGUOUS: 'AMBIGUOUS',
  };
  throw new SocialRequestError(map[error.reason], {
    beforeWrite: error.beforeWrite,
    ...(error.status !== undefined && { status: error.status }),
    diagnostic: toProviderDiagnostic({
      operation: error.operation,
      code: error.code,
      subcode: error.subcode,
      type: error.type,
      message: error.providerMessage,
      fbtraceId: error.fbtraceId,
    }),
    ...(error.retryAfterMs !== undefined && {
      retryAt: Math.ceil((now() + error.retryAfterMs) / 1000),
    }),
  });
}

const imagePost = (post: SocialPost): MetaImagePost => ({
  imageUrl: post.image.url,
  caption: post.text,
  altText: post.image.alt,
});

const found = (result: MetaReconcileResult): PublishedSocialPost | null =>
  result.status === 'ABSENT'
    ? null
    : { postId: result.postId, ...(result.permalink && { permalink: result.permalink }) };

export function createInstagramChannel(options: {
  graph: GraphClient;
  instagramUserId: string;
  expectedUsername?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}) {
  const now = options.now ?? options.graph.now;
  const client = createInstagramClient(options);
  return {
    channel: 'instagram',
    async publish(post: SocialPost, { deadline }: { deadline: number }) {
      try {
        return await client.publish(imagePost(post), { deadline });
      } catch (error) {
        return toSocialError(error, now);
      }
    },
    async findPublished(permalink: string, since: string) {
      try {
        return found(await client.reconcile({ since: new Date(since), marker: permalink }));
      } catch (error) {
        return toSocialError(error, now);
      }
    },
    async check() {
      try {
        const { instagramUserId, username } = await client.check();
        return { accountId: instagramUserId, username };
      } catch (error) {
        return toSocialError(error, now);
      }
    },
  } satisfies SocialChannelClient;
}

export function createFacebookChannel(options: {
  graph: GraphClient;
  pageId: string;
  /** Si se indica, `check` exige que la página tenga vinculada esa cuenta de Instagram. */
  instagramUserId?: string;
}) {
  const now = options.graph.now;
  const client = createFacebookPageClient(options);
  return {
    channel: 'facebook',
    async publish(post: SocialPost, { deadline }: { deadline: number }) {
      try {
        const { postId, permalink } = await client.publish(imagePost(post), { deadline });
        return { postId, permalink };
      } catch (error) {
        return toSocialError(error, now);
      }
    },
    async findPublished(permalink: string, since: string) {
      try {
        return found(await client.reconcile({ since: new Date(since), marker: permalink }));
      } catch (error) {
        return toSocialError(error, now);
      }
    },
    async check() {
      try {
        const page = await client.check();
        if (
          options.instagramUserId !== undefined &&
          page.linkedInstagram?.id !== options.instagramUserId
        ) {
          throw new MetaRequestError('AUTH', true, { operation: 'Facebook linked Instagram' });
        }
        return { accountId: page.pageId, username: page.name };
      } catch (error) {
        return toSocialError(error, now);
      }
    },
  } satisfies SocialChannelClient;
}

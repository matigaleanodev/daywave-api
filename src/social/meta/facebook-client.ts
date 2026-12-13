import { MetaRequestError, type GraphClient } from './graph.ts';
import type { MetaImagePost } from './instagram-client.ts';
import { findByMarker, type MetaReconcileResult } from './reconcile.ts';

/**
 * Publicación de una foto en la página de Facebook (Pages API): POST /{page-id}/photos con la URL
 * pública de la imagen. Es una sola escritura; la reconciliación busca en published_posts.
 */

/** Formatos y tamaño aceptados por POST /{page-id}/photos. */
export const FACEBOOK_IMAGE_SPEC = {
  formats: ['image/jpeg', 'image/png', 'image/bmp', 'image/gif', 'image/tiff'],
  maxBytes: 10 * 1024 * 1024,
} as const;

const POST_ID = /^\d+_\d+$/;

export function createFacebookPageClient(options: { graph: GraphClient; pageId: string }) {
  const { graph, pageId } = options;

  async function verifyIdentity(deadline?: number) {
    const body = await graph.get(pageId, { fields: 'id,name' }, { deadline });
    if (body.id !== pageId) {
      throw new MetaRequestError('AUTH', true, { operation: 'Facebook page identity' });
    }
    return typeof body.name === 'string' ? body.name : '';
  }

  return {
    verifyIdentity,

    /** Solo lectura: confirma la página y la cuenta de Instagram vinculada a ella. */
    async check() {
      const body = await graph.get(pageId, {
        fields: 'id,name,instagram_business_account{id,username}',
      });
      if (body.id !== pageId) {
        throw new MetaRequestError('AUTH', true, { operation: 'Facebook page identity' });
      }
      const linked = body.instagram_business_account as Record<string, unknown> | undefined;
      return {
        pageId,
        name: typeof body.name === 'string' ? body.name : '',
        linkedInstagram:
          typeof linked?.id === 'string'
            ? {
                id: linked.id,
                ...(typeof linked.username === 'string' && { username: linked.username }),
              }
            : undefined,
      };
    },

    async publish(post: MetaImagePost, { deadline }: { deadline: number }) {
      let url: URL | undefined;
      try {
        url = new URL(post.imageUrl);
      } catch {
        url = undefined;
      }
      if (url?.protocol !== 'https:' || post.caption.trim() === '') {
        throw new MetaRequestError('REJECTED', true, { operation: 'Facebook post validation' });
      }
      await verifyIdentity(deadline);
      const body = await graph.post(
        `${pageId}/photos`,
        {
          url: post.imageUrl,
          caption: post.caption,
          ...(post.altText !== undefined && { alt_text_custom: post.altText }),
          published: 'true',
        },
        { publishing: true, deadline },
      );
      if (typeof body.post_id !== 'string' || !POST_ID.test(body.post_id)) {
        throw new MetaRequestError('AMBIGUOUS', false, { operation: 'POST photos' });
      }
      return {
        postId: body.post_id,
        ...(typeof body.id === 'string' && { photoId: body.id }),
        // Meta documenta la URL de un post de página como https://www.facebook.com/{post-id}.
        permalink: `https://www.facebook.com/${body.post_id}`,
      };
    },

    reconcile(input: { since: Date; until?: Date; marker: string }): Promise<MetaReconcileResult> {
      return findByMarker(graph, `${pageId}/published_posts`, {
        fields: 'id,message,created_time,permalink_url',
        text: 'message',
        link: 'permalink_url',
        ...input,
      });
    },
  };
}

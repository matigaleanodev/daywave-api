import { MetaRequestError, type GraphClient } from './graph.ts';
import { assertMarker, findByMarker, type MetaReconcileResult } from './reconcile.ts';

/**
 * Publicación de una imagen en Instagram (Instagram API con Facebook Login): verificar la cuenta,
 * revisar el cupo de 24 h, crear el contenedor (no publica), esperar `FINISHED` y llamar a
 * `media_publish`, que es el único paso que crea una publicación visible.
 */

/** Cuenta oficial (enlace del footer de la web): se verifica antes de cada publicación. */
export const DAYWAVE_INSTAGRAM_USERNAME = 'daywave365';

export const INSTAGRAM_LIMITS = {
  captionChars: 2200,
  hashtags: 30,
  mentions: 20,
  altTextChars: 1000,
} as const;

/** Especificación de imagen de feed según la referencia de IG User Media. */
export const INSTAGRAM_IMAGE_SPEC = {
  format: 'image/jpeg',
  maxBytes: 8 * 1024 * 1024,
  minWidth: 320,
  maxWidth: 1440,
  /** Ancho/alto entre 4:5 y 1.91:1. */
  minAspectRatio: 4 / 5,
  maxAspectRatio: 1.91,
  colorSpace: 'sRGB',
} as const;

export interface MetaImagePost {
  /** URL https pública de un JPEG; Meta la descarga al crear el contenedor. */
  imageUrl: string;
  caption: string;
  altText?: string;
}

export interface InstagramPublishOptions {
  deadline: number;
  /** Se espera antes de publicar: permite guardar el contenedor para reconciliar. */
  onContainer?: (containerId: string) => Promise<void>;
}

const ID = /^\d+$/;
/** Margen para empezar `media_publish` antes del plazo después de la última consulta de estado. */
const PUBLISH_RESERVE_MS = 3_000;
const POLL_DELAYS_MS = [1_000, 2_000, 3_000, 5_000, 8_000, 13_000, 20_000];

export function validateInstagramPost(post: MetaImagePost): string | undefined {
  let url: URL;
  try {
    url = new URL(post.imageUrl);
  } catch {
    return 'INVALID_IMAGE_URL';
  }
  if (url.protocol !== 'https:') return 'INVALID_IMAGE_URL';
  if ([...post.caption].length > INSTAGRAM_LIMITS.captionChars) return 'CAPTION_TOO_LONG';
  if ((post.caption.match(/(^|\s)#[^\s#]+/gu) ?? []).length > INSTAGRAM_LIMITS.hashtags) {
    return 'TOO_MANY_HASHTAGS';
  }
  if ((post.caption.match(/(^|\s)@[\w.]+/gu) ?? []).length > INSTAGRAM_LIMITS.mentions) {
    return 'TOO_MANY_MENTIONS';
  }
  if (post.altText !== undefined && [...post.altText].length > INSTAGRAM_LIMITS.altTextChars) {
    return 'ALT_TEXT_TOO_LONG';
  }
  return undefined;
}

export function createInstagramClient(options: {
  graph: GraphClient;
  instagramUserId: string;
  /** Usuario de la cuenta oficial; por defecto `daywave365`. Se verifica antes de publicar. */
  expectedUsername?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}) {
  const { graph, instagramUserId: igId } = options;
  const expectedUsername = (options.expectedUsername ?? DAYWAVE_INSTAGRAM_USERNAME).toLowerCase();
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));

  const beforeWrite = (error: unknown): never => {
    if (error instanceof MetaRequestError && !error.beforeWrite) {
      throw new MetaRequestError(error.reason === 'DUPLICATE' ? 'REJECTED' : 'TRANSIENT', true, {
        operation: 'Instagram preparation',
      });
    }
    throw error;
  };

  async function verifyIdentity(deadline?: number) {
    const body = await graph.get(igId, { fields: 'id,username' }, { deadline });
    if (
      body.id !== igId ||
      typeof body.username !== 'string' ||
      body.username.toLowerCase() !== expectedUsername
    ) {
      throw new MetaRequestError('AUTH', true, { operation: 'Instagram identity' });
    }
    return body.username;
  }

  async function quota(deadline?: number) {
    const body = await graph.get(
      `${igId}/content_publishing_limit`,
      { fields: 'quota_usage,config' },
      { deadline },
    );
    const entry = Array.isArray(body.data) ? (body.data[0] as Record<string, unknown>) : undefined;
    const config = entry?.config as Record<string, unknown> | undefined;
    if (typeof entry?.quota_usage !== 'number' || typeof config?.quota_total !== 'number') {
      throw new MetaRequestError('TRANSIENT', true, { operation: 'Instagram quota' });
    }
    return { usage: entry.quota_usage, total: config.quota_total };
  }

  async function containerStatus(containerId: string, deadline?: number) {
    if (!ID.test(containerId)) throw new MetaRequestError('REJECTED', true);
    const body = await graph.get(containerId, { fields: 'status_code,status' }, { deadline });
    if (typeof body.status_code !== 'string') {
      throw new MetaRequestError('TRANSIENT', true, { operation: 'Instagram container status' });
    }
    return body.status_code as 'EXPIRED' | 'ERROR' | 'FINISHED' | 'IN_PROGRESS' | 'PUBLISHED';
  }

  async function waitUntilFinished(containerId: string, deadline: number) {
    for (let attempt = 0; ; attempt += 1) {
      const status = await containerStatus(containerId, deadline - PUBLISH_RESERVE_MS);
      if (status === 'FINISHED') return;
      if (status === 'ERROR') {
        throw new MetaRequestError('MEDIA', true, {
          operation: 'Instagram container',
          containerId,
        });
      }
      if (status !== 'IN_PROGRESS') {
        throw new MetaRequestError('TRANSIENT', true, {
          operation: 'Instagram container',
          containerId,
        });
      }
      const delay = POLL_DELAYS_MS[Math.min(attempt, POLL_DELAYS_MS.length - 1)]!;
      if (now() + delay + PUBLISH_RESERVE_MS + 1_000 > deadline) {
        // Queda sin publicar y vence solo a las 24 h: el próximo intento crea otro.
        throw new MetaRequestError('TRANSIENT', true, {
          operation: 'Instagram container',
          containerId,
        });
      }
      await sleep(delay);
    }
  }

  return {
    verifyIdentity,
    quota,
    containerStatus,

    /** Comprobación de conectividad de solo lectura para el procedimiento de pruebas. */
    async check() {
      const username = await verifyIdentity();
      const { usage, total } = await quota();
      return { instagramUserId: igId, username, quotaUsage: usage, quotaTotal: total };
    },

    async publish(post: MetaImagePost, { deadline, onContainer }: InstagramPublishOptions) {
      const invalid = validateInstagramPost(post);
      if (invalid) {
        throw new MetaRequestError('REJECTED', true, { operation: `Instagram ${invalid}` });
      }
      let containerId: string;
      try {
        await verifyIdentity(deadline);
        const { usage, total } = await quota(deadline);
        if (usage >= total) {
          throw new MetaRequestError('PUBLISH_LIMIT', true, { operation: 'Instagram quota' });
        }
        const created = await graph.post(
          `${igId}/media`,
          {
            image_url: post.imageUrl,
            caption: post.caption,
            ...(post.altText !== undefined && { alt_text: post.altText }),
          },
          { deadline },
        );
        if (typeof created.id !== 'string' || !ID.test(created.id)) {
          throw new MetaRequestError('TRANSIENT', true, { operation: 'Instagram container' });
        }
        containerId = created.id;
      } catch (error) {
        return beforeWrite(error);
      }
      await onContainer?.(containerId);
      await waitUntilFinished(containerId, deadline);

      let published: Record<string, unknown>;
      try {
        published = await graph.post(
          `${igId}/media_publish`,
          { creation_id: containerId },
          { publishing: true, deadline },
        );
      } catch (error) {
        if (error instanceof MetaRequestError) error.containerId = containerId;
        throw error;
      }
      if (typeof published.id !== 'string' || !ID.test(published.id)) {
        throw new MetaRequestError('AMBIGUOUS', false, {
          operation: 'Instagram publish',
          containerId,
        });
      }
      const postId = published.id;
      try {
        const media = await graph.get(postId, { fields: 'permalink' }, { deadline });
        if (typeof media.permalink === 'string' && media.permalink.startsWith('https://')) {
          return { postId, permalink: media.permalink };
        }
      } catch {
        // Ya está publicado: el permalink es opcional.
      }
      return { postId };
    },

    /**
     * Determina si una publicación ambigua existe. Con el contenedor, cualquier estado distinto de
     * PUBLISHED prueba que no se publicó; si figura publicado, busca el ID por el marcador.
     */
    async reconcile(input: {
      since: Date;
      until?: Date;
      marker: string;
      containerId?: string;
    }): Promise<MetaReconcileResult> {
      assertMarker(input.marker);
      let publishedByContainer = false;
      if (input.containerId) {
        try {
          const status = await containerStatus(input.containerId);
          if (status !== 'PUBLISHED') return { status: 'ABSENT' };
          publishedByContainer = true;
        } catch (error) {
          // Un contenedor que Meta ya no encuentra no prueba nada: se busca por el marcador.
          if (!(error instanceof MetaRequestError) || error.subcode !== 2207006) throw error;
        }
      }
      const found = await findByMarker(graph, `${igId}/media`, {
        fields: 'id,caption,timestamp,permalink',
        text: 'caption',
        link: 'permalink',
        ...input,
      });
      if (found.status === 'ABSENT' && publishedByContainer) {
        throw new MetaRequestError('AMBIGUOUS', true, {
          operation: 'Instagram reconcile',
          containerId: input.containerId!,
        });
      }
      return found;
    },
  };
}

import { createHash } from 'node:crypto';
/**
 * Compositor real: texto en inglés por canal y alt (hilo 4), imagen propia de Daywave renderizada
 * una sola vez por edición y subida a un `SocialImageHost` que devuelve una URL HTTPS que Meta
 * pueda descargar. La funda lleva la tapa de Cover Art Archive si la hay; nunca portadas de Spotify.
 */
import type { FetchEditionCover } from './art/cover-fetch.ts';
import { socialArtInputOf } from './art/edition-input.ts';
import type { SocialArtRenderer } from './art/types.ts';
import { composeSocialAltText, composeSocialText } from './text/captions.ts';
import type { SocialComposer, SocialEdition } from './types.ts';

/** Dónde queda la imagen para que Meta la descargue (implementación real: infraestructura). */
export interface SocialImageHost {
  publish(objectKey: string, bytes: Uint8Array, contentType: string): Promise<{ url: string }>;
}

export interface SocialComposerDependencies {
  /** Carga diferida: el WASM y las fuentes solo se leen si hay algo que publicar. */
  renderer: () => Promise<SocialArtRenderer>;
  host: SocialImageHost;
  /** Tapa del disco para la funda; sin ella, o si falla, va la funda de Daywave. */
  cover?: FetchEditionCover;
}

/**
 * Clave relativa al prefijo del host (una imagen por edición, la misma para los tres canales):
 * `2027-01-02.jpg`, `2027-01-05/ext_x.jpg`, `pre_<id>.jpg`.
 */
export function socialImageKey(editionKey: string): string {
  return `${editionKey.replace('#', '/')}.jpg`;
}

export function createSocialComposer(deps: SocialComposerDependencies): SocialComposer {
  let renderer: Promise<SocialArtRenderer> | undefined;
  const images = new Map<string, Promise<string | undefined>>();

  const imageUrl = (edition: SocialEdition) => {
    let url = images.get(edition.key);
    if (!url) {
      url = (async () => {
        renderer ??= deps.renderer();
        const loaded = await renderer.catch((error: unknown) => {
          renderer = undefined;
          throw error;
        });
        const cover = deps.cover ? await deps.cover(edition).catch(() => null) : null;
        const image = loaded.render(socialArtInputOf(edition, cover ?? undefined));
        if (image.degraded) return undefined;
        const digest = createHash('sha256').update(image.bytes).digest('hex');
        const key = socialImageKey(edition.key).replace(/\.jpg$/, `-${digest}.jpg`);
        return (await deps.host.publish(key, image.bytes, image.contentType)).url;
      })();
      images.set(edition.key, url);
      url.catch(() => images.delete(edition.key));
    }
    return url;
  };

  return {
    async compose(edition, channel) {
      let text;
      try {
        text = composeSocialText(channel, edition);
      } catch {
        return { ok: false, reason: 'INVALID_PERMALINK' };
      }
      if (!text.ok) return { ok: false, reason: text.reason };
      const url = await imageUrl(edition);
      if (!url) return { ok: false, reason: 'IMAGE_TEXT_UNRENDERABLE' };
      return {
        ok: true,
        post: { text: text.text, image: { url, alt: composeSocialAltText(edition) } },
      };
    },
  };
}

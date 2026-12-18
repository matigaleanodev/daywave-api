/**
 * Contratos de la distribución en Instagram, Threads y Facebook (sesión 10).
 *
 * El orquestador (`distribute.ts`) arma una `SocialEdition` visible, pide a un `SocialComposer`
 * el texto y la imagen de cada canal y publica con el `SocialChannelClient` de ese canal. Cada
 * canal tiene su propio registro `DIST` y su propia máquina de estados: ningún canal depende de
 * otro y la web no depende de ninguno.
 */
import type { IsoDate } from '../shared/dates.ts';
import type { ProviderDiagnostic } from './provider-diagnostic.ts';

export const PREVIEW_EDITION_LABEL = 'PREVIEW EDITION';

export interface RomanizedNames {
  title?: string;
  artist?: string;
  album?: string;
}

export const SOCIAL_CHANNELS = ['instagram', 'threads', 'facebook'] as const;
export type SocialChannel = (typeof SOCIAL_CHANNELS)[number];

export const isSocialChannel = (value: string): value is SocialChannel =>
  (SOCIAL_CHANNELS as readonly string[]).includes(value);

/**
 * Lo que se publica de una edición. Solo se arma para ediciones visibles (u operador explícito en
 * las pruebas de prelanzamiento): nunca lleva datos de una fecha futura ni nada de Spotify más
 * allá de los metadatos públicos.
 */
export interface SocialEdition {
  /**
   * Identidad de la edición: `YYYY-MM-DD` (ordinaria), `YYYY-MM-DD#ext_…` (extraordinaria) o
   * `pre_<id>` (prueba de prelanzamiento, que no consume fecha, número ni `DIST` oficial).
   */
  key: string;
  kind: 'daily' | 'extra' | 'prelaunch';
  /** Fecha editorial. En una prueba de prelanzamiento es solo la fecha de la prueba. */
  editionDate: IsoDate;
  /** Número de edición de tres cifras; solo en la ordinaria. */
  folio?: string;
  title: string;
  artist: string;
  album: string;
  romanized?: RomanizedNames;
  releaseYear: number;
  /** Nota editorial en inglés (`descriptionEn`), completa y sin recortes. */
  note: string;
  /**
   * Enlace permanente en inglés. El texto de cada canal DEBE incluirlo tal cual: la
   * reconciliación busca la publicación propia por este enlace.
   */
  permalink: string;
  /** Solo en pruebas: formato que se ensaya y la marca obligatoria de prelanzamiento. */
  prelaunch?: { format: 'daily' | 'extra'; label: string };
}

/** Pieza lista para un canal: texto final y una imagen propia de Daywave con URL pública. */
export interface SocialPost {
  text: string;
  image: { url: string; alt: string };
}

export type SocialComposeResult = { ok: true; post: SocialPost } | { ok: false; reason: string };

/** Hilo 4: textos en inglés e imágenes propias (nunca portadas de Spotify). */
export interface SocialComposer {
  compose(edition: SocialEdition, channel: SocialChannel): Promise<SocialComposeResult>;
}

/** Resultado de comprobar credenciales y cuenta, sin escribir nada. */
export interface SocialAccountCheck {
  accountId: string;
  username?: string;
  /** Instante ISO de vencimiento del token, si el proveedor lo informa. */
  tokenExpiresAt?: string;
  permissions?: string[];
}

export interface PublishedSocialPost {
  postId: string;
  permalink?: string;
}

/**
 * Hilos 2 y 3: un cliente por canal. Debe validar la identidad de la cuenta oficial antes de
 * escribir y lanzar `SocialRequestError` ante cualquier fallo conocido.
 */
export interface SocialChannelClient {
  readonly channel: SocialChannel;
  /** Solo lectura: identidad de la cuenta oficial, permisos y vencimiento del token. */
  check(): Promise<SocialAccountCheck>;
  /**
   * Publica una sola vez. `deadline` (epoch ms) es el último instante para iniciar el paso que
   * hace visible la publicación; pasado ese punto lanza `RESERVATION_EXPIRED` con `beforeWrite`.
   */
  publish(post: SocialPost, options: { deadline: number }): Promise<PublishedSocialPost>;
  /**
   * Busca entre las publicaciones propias creadas desde `since` (ISO) la que contiene `permalink`
   * en su texto. `null` solo si la búsqueda fue completa y no la encontró.
   */
  findPublished(permalink: string, since: string): Promise<PublishedSocialPost | null>;
}

export type SocialFailure =
  /** Token inválido, vencido, sin permisos o cuenta distinta de la oficial. */
  | 'AUTH'
  /** Límite de tasa o de publicaciones; `retryAt` cuando el proveedor lo informa. */
  | 'RATE_LIMIT'
  /** No se sabe si quedó publicado (corte, 5xx, respuesta ilegible después de escribir). */
  | 'AMBIGUOUS'
  /** El proveedor rechazó el contenido: reintentar no lo resuelve. */
  | 'REJECTED'
  /** El proveedor no está disponible y seguro no se escribió (por ejemplo, un 5xx al crear el contenedor). */
  | 'UNAVAILABLE'
  /** Se venció la reserva antes de escribir. */
  | 'RESERVATION_EXPIRED';

export class SocialRequestError extends Error {
  /** Motivo sanitizado del proveedor, si lo informó. Se guarda en el registro de distribución. */
  readonly diagnostic?: ProviderDiagnostic;
  readonly reason: SocialFailure;
  /** `true` si con certeza no se hizo visible nada (falló antes del paso que publica). */
  readonly beforeWrite: boolean;
  readonly status?: number;
  /** Epoch en segundos desde el que conviene reintentar. */
  readonly retryAt?: number;

  constructor(
    reason: SocialFailure,
    options: {
      beforeWrite?: boolean;
      status?: number;
      retryAt?: number;
      diagnostic?: ProviderDiagnostic | undefined;
    } = {},
  ) {
    super(`Social request failed: ${reason}`);
    this.name = 'SocialRequestError';
    this.reason = reason;
    this.beforeWrite = options.beforeWrite ?? false;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAt !== undefined) this.retryAt = options.retryAt;
    if (options.diagnostic !== undefined) this.diagnostic = options.diagnostic;
  }
}

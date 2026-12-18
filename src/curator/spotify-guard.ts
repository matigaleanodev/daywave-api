/**
 * Nada obtenido de Spotify entra al modelo (política §2). Esta guarda recorre lo que se va a
 * enviar y lanza si encuentra una clave o un valor de Spotify. Es una red de seguridad: la
 * defensa principal es que el contexto se arma con una lista de campos permitidos.
 */

export class SpotifyLeakError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`Spotify data must not reach the curator model (${path})`);
    this.name = 'SpotifyLeakError';
    this.path = path;
  }
}

const FORBIDDEN_KEY = /spotify|^trackid$|^track_id$|^linkedat$|^preview_?url$|^popularity$/i;
const FORBIDDEN_VALUE =
  /open\.spotify\.com|api\.spotify\.com|i\.scdn\.co|\bspotify:(track|album|artist|playlist):/i;

/** Lanza `SpotifyLeakError` con la ruta del primer dato de Spotify encontrado. */
export function assertSpotifyFree(value: unknown, path = '$'): void {
  if (typeof value === 'string') {
    if (FORBIDDEN_VALUE.test(value)) throw new SpotifyLeakError(path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSpotifyFree(item, `${path}[${index}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      if (FORBIDDEN_KEY.test(key)) throw new SpotifyLeakError(`${path}.${key}`);
      assertSpotifyFree(inner, `${path}.${key}`);
    }
  }
}

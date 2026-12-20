/**
 * Criterios que la carga manual rechaza. `music-anniversary` queda deshabilitado: la fecha de un
 * álbum en Spotify no prueba la fecha original de la canción y no hay una fuente independiente
 * integrada para verificarla. Se conserva el nombre porque puede existir en registros ya guardados.
 */
export const DISABLED_CRITERIA: readonly string[] = ['music-anniversary'];

/**
 * Rutas de la API pública, de solo lectura. Sin dependencias: las importan el router y la
 * infraestructura, que declara exactamente estas rutas en API Gateway (sin comodines).
 */
export const PUBLIC_ROUTES = [
  '/api/tracks/today',
  '/api/tracks/{date}',
  '/api/tracks',
  // Extraordinarias (sesión 07): separadas de las ordinarias, que no las incluyen.
  '/api/extras',
  '/api/extras/{date}/{id}',
  // Reproducción bajo demanda: el ID de Spotify se resuelve en el momento y no se guarda.
  '/api/tracks/{date}/spotify',
  '/api/extras/{date}/{id}/spotify',
  // Tapa del disco (MusicBrainz): solo el MBID; la imagen la sirve Cover Art Archive.
  '/api/tracks/{date}/cover-art',
  '/api/extras/{date}/{id}/cover-art',
] as const;

export type PublicRoute = (typeof PUBLIC_ROUTES)[number];

/** `GET /api/...`, como los `routeKey` de API Gateway. */
export const PUBLIC_ROUTE_KEYS = PUBLIC_ROUTES.map((path) => `GET ${path}`);

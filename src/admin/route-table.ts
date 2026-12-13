/**
 * Rutas de la API protegida. Sin dependencias: la importan el handler y la infraestructura, que
 * declara exactamente estas rutas en API Gateway (sin comodines), todas con autorización IAM.
 */
export const ADMIN_BASE_PATH = '/api/admin';

export type AdminMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export const ADMIN_ROUTES = [
  ['GET', '/works'],
  ['POST', '/works'],
  ['GET', '/works/{id}'],
  ['PATCH', '/works/{id}'],
  ['POST', '/works/{id}/enrich'],
  ['PUT', '/works/{id}/spotify'],
  // Cola e inspección
  ['GET', '/entries'],
  ['POST', '/entries'],
  ['GET', '/entries/{id}'],
  ['PATCH', '/entries/{id}'],
  ['POST', '/entries/{id}/approve'],
  ['POST', '/entries/{id}/reject'],
  ['PUT', '/entries/{id}/x-note'],
  // Programación
  ['GET', '/calendar'],
  ['PUT', '/days/{date}'],
  ['POST', '/days/{date}/postpone'],
  ['PUT', '/days/{date}/pin'],
  ['DELETE', '/days/{date}/pin'],
  ['GET', '/days/{date}/decision'],
  // Vetos
  ['GET', '/vetoes'],
  ['PUT', '/vetoes/{scope}/{id}'],
  ['DELETE', '/vetoes/{scope}/{id}'],
  // Banco, avisos e historial
  ['GET', '/bank'],
  ['PUT', '/bank'],
  ['GET', '/alerts'],
  ['GET', '/history'],
  // X (09b)
  ['GET', '/x/next'],
  ['GET', '/editions/{key}/x'],
  // Extraordinarias (07): solo por pedido explícito de Mati; ningún job tiene esta ruta.
  ['GET', '/extras'],
  ['POST', '/extras'],
  ['GET', '/extras/{date}/{id}'],
  // Efemérides (08): registro, verificación y reservas de fecha. La ruta fija va antes que {id}.
  ['GET', '/events'],
  ['POST', '/events'],
  ['GET', '/events/collection'],
  ['GET', '/events/{id}'],
  ['PATCH', '/events/{id}'],
  ['POST', '/events/{id}/verify'],
  ['POST', '/events/{id}/reject'],
  ['POST', '/events/{id}/reopen'],
  ['POST', '/events/{id}/reverify'],
  ['GET', '/reservations'],
  ['PUT', '/days/{date}/reservation'],
  ['DELETE', '/days/{date}/reservation'],
] as const satisfies readonly (readonly [AdminMethod, string])[];

export const adminPath = (path: string) => `${ADMIN_BASE_PATH}${path}`;

/** `MÉTODO /api/admin/...`, como los `routeKey` de API Gateway. */
export const ADMIN_ROUTE_KEYS = ADMIN_ROUTES.map(
  ([method, path]) => `${method} ${adminPath(path)}`,
);

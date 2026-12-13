// Marcador de lugar hasta cablear src/admin: toda ruta responde 501 sin tocar datos.
export const handler = async (): Promise<{
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}> => ({
  statusCode: 501,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify({ error: { code: 'NOT_IMPLEMENTED', message: 'Not implemented' } }),
});

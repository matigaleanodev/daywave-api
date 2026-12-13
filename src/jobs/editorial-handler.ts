// Marcador de lugar: el hilo 4 (tick editorial) reemplaza este archivo entero. Mientras tanto la
// Lambda no hace nada; su schedule se sintetiza DISABLED.
export const handler = async (): Promise<{ status: 'skipped' }> => {
  console.log(JSON.stringify({ event: 'editorial-tick', status: 'skipped', reason: 'not-wired' }));
  return { status: 'skipped' };
};

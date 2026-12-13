/**
 * Token de larga duración de Threads (60 días). Se renueva desde la Lambda social cuando el valor
 * guardado en Parameter Store tiene una semana o más (Threads exige al menos 24 h y que no haya
 * vencido). Solo se escribe el token; la huella de siembra la mantiene la sincronización desde
 * GitHub, que así no pisa un token ya renovado. Nunca se registran valores.
 */
export const THREADS_TOKEN_REFRESH_AFTER_MS = 7 * 24 * 60 * 60_000;

export interface ThreadsTokenStore {
  read(): Promise<{ accessToken: string; updatedAt: Date }>;
  write(accessToken: string): Promise<void>;
}

export interface ThreadsTokenDependencies {
  now: () => Date;
  store: ThreadsTokenStore;
  /** Llama a `th_refresh_token` con el token vigente y devuelve el nuevo. */
  refresh: (accessToken: string) => Promise<{ accessToken: string }>;
}

export interface CurrentThreadsToken {
  accessToken: string;
  refreshed: boolean;
  /** Nombre del error, nunca su mensaje (podría contener el token). */
  refreshError?: string;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'Unknown');

export async function currentThreadsToken(
  deps: ThreadsTokenDependencies,
): Promise<CurrentThreadsToken> {
  const stored = await deps.store.read();
  if (deps.now().getTime() - stored.updatedAt.getTime() < THREADS_TOKEN_REFRESH_AFTER_MS) {
    return { accessToken: stored.accessToken, refreshed: false };
  }
  let renewed: string;
  try {
    renewed = (await deps.refresh(stored.accessToken)).accessToken;
  } catch (error) {
    return { accessToken: stored.accessToken, refreshed: false, refreshError: errorName(error) };
  }
  try {
    await deps.store.write(renewed);
  } catch (error) {
    const refreshError = errorName(error);
    const accessToken =
      refreshError === 'TokenReplaced' ? (await deps.store.read()).accessToken : renewed;
    return { accessToken, refreshed: false, refreshError };
  }
  return { accessToken: renewed, refreshed: true };
}

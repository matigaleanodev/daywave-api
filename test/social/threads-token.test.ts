import { describe, expect, it, vi } from 'vitest';
import {
  currentThreadsToken,
  THREADS_TOKEN_REFRESH_AFTER_MS,
} from '../../src/social/threads-token.ts';

const DAY = 24 * 60 * 60_000;
const NOW = new Date('2027-01-20T12:00:00Z');

function tokenStore(updatedAt: Date) {
  const written: string[] = [];
  return {
    written,
    read: vi.fn(async () => ({ accessToken: 'old-token', updatedAt })),
    write: vi.fn(async (token: string) => {
      written.push(token);
    }),
  };
}

describe('currentThreadsToken', () => {
  it('usa el token guardado si se renovó hace menos de una semana', async () => {
    const store = tokenStore(new Date(NOW.getTime() - 6 * DAY));
    const refresh = vi.fn();

    const result = await currentThreadsToken({ now: () => NOW, store, refresh });

    expect(result).toEqual({ accessToken: 'old-token', refreshed: false });
    expect(refresh).not.toHaveBeenCalled();
    expect(store.written).toEqual([]);
  });

  it('renueva el token viejo, lo guarda y usa el nuevo', async () => {
    const store = tokenStore(new Date(NOW.getTime() - THREADS_TOKEN_REFRESH_AFTER_MS));
    const refresh = vi.fn(async (token: string) => ({ accessToken: `${token}-renewed` }));

    const result = await currentThreadsToken({ now: () => NOW, store, refresh });

    expect(refresh).toHaveBeenCalledWith('old-token');
    expect(store.written).toEqual(['old-token-renewed']);
    expect(result).toEqual({ accessToken: 'old-token-renewed', refreshed: true });
  });

  it('si la renovación falla sigue con el token vigente y lo informa sin el valor', async () => {
    const store = tokenStore(new Date(NOW.getTime() - 30 * DAY));
    const refresh = vi.fn(async () => {
      throw new Error('token old-token rejected');
    });

    const result = await currentThreadsToken({ now: () => NOW, store, refresh });

    expect(result).toEqual({ accessToken: 'old-token', refreshed: false, refreshError: 'Error' });
    expect(store.written).toEqual([]);
  });

  it('si no se pudo guardar el token nuevo lo usa igual en esta corrida', async () => {
    const store = tokenStore(new Date(NOW.getTime() - 30 * DAY));
    store.write.mockRejectedValueOnce(new Error('AccessDenied'));

    const result = await currentThreadsToken({
      now: () => NOW,
      store,
      refresh: async () => ({ accessToken: 'new-token' }),
    });

    expect(result).toEqual({ accessToken: 'new-token', refreshed: false, refreshError: 'Error' });
  });
});

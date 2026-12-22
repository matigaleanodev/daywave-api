import { describe, expect, it, vi } from 'vitest';
import { reconcileXEdition } from '../../src/x-posts/reconcile.ts';

const date = '2027-01-02';
const state = {
  status: 'UNKNOWN',
  attemptId: 'attempt',
  updatedAt: date + 'T12:00:00.000Z',
} as const;

const dependencies = (
  timeline = { posts: [] as { id: string; entities?: { urls: { expanded_url: string }[] } }[] },
) => ({
  now: () => new Date(date + 'T12:16:00Z'),
  store: { read: vi.fn(async () => state), reserve: vi.fn(), finish: vi.fn(async () => true) },
  client: { ownPosts: vi.fn(async () => ({ ...timeline, nextToken: undefined })) },
});

describe('reconcileXEdition', () => {
  it('adopta el post propio por URL exacta', async () => {
    const deps = dependencies({
      posts: [
        {
          id: '42',
          entities: {
            urls: [{ expanded_url: 'https://daywave.club/tracks/2027-01-02' }],
          },
        },
      ],
    });
    expect(await reconcileXEdition(deps, date)).toMatchObject({ status: 'POSTED', postId: '42' });
    expect(deps.store.finish).toHaveBeenCalledWith(
      date,
      state,
      expect.objectContaining({ status: 'POSTED' }),
    );
  });

  it('adopta un post publicado con el enlace del dominio anterior', async () => {
    const deps = dependencies({
      posts: [
        {
          id: '43',
          entities: {
            urls: [{ expanded_url: 'https://daywave.matiasgaleano.dev/tracks/2027-01-02' }],
          },
        },
      ],
    });
    expect(await reconcileXEdition(deps, date)).toMatchObject({ status: 'POSTED', postId: '43' });
  });

  it('habilita un nuevo intento solo tras una lectura completa y al menos 15 minutos', async () => {
    const deps = dependencies();
    const early = { ...deps, now: () => new Date(date + 'T12:14:59Z') };
    expect(await reconcileXEdition(early, date)).toMatchObject({ status: 'UNKNOWN' });
    expect(deps.store.finish).not.toHaveBeenCalled();
    expect(await reconcileXEdition(deps, date)).toMatchObject({ status: 'RETRYABLE' });
  });
});

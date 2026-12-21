import { afterEach, describe, expect, it, vi } from 'vitest';
import { spotifyPlaybackResolver } from '../../src/jobs/editorial-dependencies.ts';
import { createTimeBudget, TimeBudgetExhaustedError } from '../../src/shared/time-budget.ts';

// Ninguna prueba llama a Spotify: `fetch` es sintético y no devuelve datos del proveedor.
const tokens = { getAccessToken: () => Promise.resolve('synthetic') };
const query = { title: 'Tema 1', artist: 'Artista art_1', isrcs: [] };

afterEach(() => vi.unstubAllGlobals());

describe('resolvedor de reproducción del tick', () => {
  it('no reintenta por su cuenta: un 429 vuelve enseguida con su espera', async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(new Response('{}', { status: 429, headers: { 'retry-after': '5' } })),
    );
    vi.stubGlobal('fetch', fetch);
    const resolution = await spotifyPlaybackResolver(tokens).resolve(query);
    expect(resolution).toEqual({ kind: 'error', error: 'rate-limited', retryAfterMs: 5_000 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('respeta el presupuesto de la invocación antes de cada solicitud', async () => {
    const fetch = vi.fn(() => Promise.resolve(Response.json({ tracks: { items: [] } })));
    vi.stubGlobal('fetch', fetch);
    const budget = createTimeBudget({ deadlineMs: 5_000, reserveMs: 0, now: () => 0 });
    await expect(spotifyPlaybackResolver(tokens, budget).resolve(query)).rejects.toBeInstanceOf(
      TimeBudgetExhaustedError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});

import { describe, expect, it, vi } from 'vitest';
import { InMemoryCatalogRepository } from '../../src/catalog/in-memory-repository.ts';
import { InMemoryEditorialStore } from '../../src/editorial/store.ts';
import type { PlaybackQuery, Resolution } from '../../src/links/playback.ts';
import { createEditionResolver, linkKey } from '../../src/playlist/resolve-edition.ts';
import { catalogSnapshot, work } from '../support/editorial.ts';
import { trackId } from './support.ts';

const linkItem = (recordingId: string, data: Record<string, unknown>) => ({
  pk: 'LINK',
  date: linkKey(recordingId),
  version: 1,
  data,
});

function setup(links: ReturnType<typeof linkItem>[], answer: Resolution) {
  const catalog = new InMemoryCatalogRepository(catalogSnapshot([work(1)]));
  const store = new InMemoryEditorialStore(links);
  const resolve = vi.fn((_query: PlaybackQuery) => Promise.resolve(answer));
  const resolveEdition = createEditionResolver({ catalog, store, resolver: { resolve } });
  return { resolveEdition, resolve };
}

const EDITION = { key: '2027-01-01', date: '2027-01-01', workId: 'wrk_1', recordingId: 'rec_1' };

describe('createEditionResolver', () => {
  it('arma la consulta con el catálogo y el LINK propios y devuelve la resolución', async () => {
    const ctx = setup(
      [
        linkItem('rec_1', {
          identification: 'accepted',
          tolerate: ['other-version'],
          linkedAt: 'x',
        }),
      ],
      { kind: 'available', trackId: trackId(1) },
    );

    await expect(ctx.resolveEdition(EDITION)).resolves.toEqual({
      kind: 'available',
      trackId: trackId(1),
    });
    expect(ctx.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Tema 1', isrcs: [], tolerate: ['other-version'] }),
      undefined,
    );
  });

  it('un LINK legado con trackId y url nunca se usa: solo cuenta tolerate', async () => {
    const legacy = { identification: 'verified', linkedAt: 'x', trackId: trackId(5), url: 'u' };
    const ctx = setup([linkItem('rec_1', legacy)], { kind: 'unavailable', reason: 'not-found' });

    await expect(ctx.resolveEdition(EDITION)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'not-found',
    });
    const query = ctx.resolve.mock.calls[0]?.[0];
    expect(JSON.stringify(query)).not.toContain(trackId(5));
    expect(query).not.toHaveProperty('tolerate');
  });

  it('sin LINK propio no resuelve: unlinked', async () => {
    const ctx = setup([], { kind: 'available', trackId: trackId(1) });
    await expect(ctx.resolveEdition(EDITION)).resolves.toEqual({ kind: 'unlinked' });
    expect(ctx.resolve).not.toHaveBeenCalled();
  });

  it('sin la obra o la grabación en el catálogo no resuelve: unlinked', async () => {
    const ctx = setup([linkItem('rec_9', { identification: 'verified', linkedAt: 'x' })], {
      kind: 'available',
      trackId: trackId(1),
    });
    await expect(ctx.resolveEdition({ ...EDITION, workId: 'wrk_9' })).resolves.toEqual({
      kind: 'unlinked',
    });
    await expect(ctx.resolveEdition({ ...EDITION, recordingId: 'rec_9' })).resolves.toEqual({
      kind: 'unlinked',
    });
    expect(ctx.resolve).not.toHaveBeenCalled();
  });

  it('pasa el alcance al resolvedor para que el presupuesto pueda cortar', async () => {
    const ctx = setup([linkItem('rec_1', { identification: 'verified', linkedAt: 'x' })], {
      kind: 'error',
      error: 'timeout',
    });
    const scope = { beforeRequest: () => undefined };
    await ctx.resolveEdition(EDITION, scope);
    expect(ctx.resolve).toHaveBeenCalledWith(expect.anything(), scope);
  });
});

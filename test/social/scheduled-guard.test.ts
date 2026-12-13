import { describe, expect, it, vi } from 'vitest';
import type { ExtraEdition } from '../../src/editorial/extra.ts';
import { createScheduledGuard } from '../../src/social/scheduled-guard.ts';
import type { DailyTrack } from '../../src/tracks/types.ts';
import { preparedTrack } from '../support/music.ts';

const track = (date: string, n: number, title: string) =>
  preparedTrack(date, n, { title, artist: `Artist ${n}` });

function repository(tracks: DailyTrack[], pageSize = 2) {
  const sorted = [...tracks].sort((a, b) => b.date.localeCompare(a.date));
  return {
    list: vi.fn(async ({ limit, before }: { limit: number; before?: string }) => {
      const rest = sorted.filter((t) => !before || t.date < before);
      const size = Math.min(limit, pageSize);
      return { items: rest.slice(0, size), hasMore: rest.length > size };
    }),
  };
}

const extra = (publishAt: string, title: string) =>
  ({ publishAt, title, artist: 'Extra Artist' }) as unknown as ExtraEdition;

describe('createScheduledGuard', () => {
  it('devuelve las canciones programadas que todavía no se ven en ninguna zona', async () => {
    const repo = repository([
      track('2026-12-30', 1, 'Old'),
      track('2027-01-01', 2, 'Launch'),
      track('2027-01-02', 3, 'Second'),
      track('2027-01-03', 4, 'Third'),
    ]);
    const guard = createScheduledGuard({
      repository: repo,
      extras: { listExtras: async () => [] },
    });

    const upcoming = await guard.upcoming(new Date('2026-12-20T00:00:00Z'));

    expect(upcoming.map((u) => u.title).sort()).toEqual(['Launch', 'Second', 'Third']);
  });

  it('deja de leer en cuanto encuentra una fecha ya publicada', async () => {
    const repo = repository(
      [
        track('2027-01-01', 1, 'Launch'),
        track('2027-01-02', 2, 'Second'),
        track('2027-01-03', 3, 'Third'),
        track('2027-01-04', 4, 'Fourth'),
      ],
      1,
    );
    const guard = createScheduledGuard({
      repository: repo,
      extras: { listExtras: async () => [] },
    });

    const upcoming = await guard.upcoming(new Date('2027-01-02T12:00:00Z'));

    expect(upcoming.map((u) => u.title)).toEqual(['Fourth']);
    expect(repo.list.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('incluye las extraordinarias que todavía no son visibles', async () => {
    const guard = createScheduledGuard({
      repository: repository([]),
      extras: {
        listExtras: async () => [
          extra('2027-01-05T15:00:00Z', 'Tribute'),
          extra('2026-12-01T00:00:00Z', 'Seen'),
        ],
      },
    });

    const upcoming = await guard.upcoming(new Date('2026-12-20T00:00:00Z'));

    expect(upcoming).toEqual([{ title: 'Tribute', artist: 'Extra Artist' }]);
  });
});

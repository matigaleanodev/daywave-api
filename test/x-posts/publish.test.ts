import { lastEligibleDate } from '../../src/playlist/eligibility.ts';
import { getLocalDate } from '../../src/shared/dates.ts';
import { isPublishedDate } from '../../src/tracks/publication.ts';
import { describe, expect, it, vi } from 'vitest';
import {
  previewXEdition,
  publishXEdition,
  type XPostRecord,
  type XPostStore,
} from '../../src/x-posts/publish.ts';
import { DESCRIPTION } from '../support/music.ts';
import { XRequestError } from '../../src/x-posts/x-client.ts';

const now = () => new Date('2027-01-02T12:00:00Z');
const date = '2027-01-02';

function dependencies() {
  let record: XPostRecord | undefined;
  return {
    now,
    repository: {
      getByDate: vi.fn(async () => ({
        date,
        title: 'Song',
        artist: 'Artist',
        album: 'Album',
        releaseYear: 1995,
        selectionCriterion: 'manual',
        createdAt: '2026-12-01T00:00:00Z',
        description: DESCRIPTION,
        descriptionEn: 'We picked this song for its patient, unhurried rhythm.',
      })),
    },
    store: {
      read: vi.fn(async () => record),
      reserve: vi.fn(async (_date: string, attemptId: string, at: string) => {
        if (record) return false;
        record = { status: 'POSTING', attemptId, updatedAt: at };
        return true;
      }),
      finish: vi.fn(
        async (_date: string, expected: XPostRecord, next: Parameters<XPostStore['finish']>[2]) => {
          if (record?.attemptId !== expected.attemptId) return false;
          record = { ...next, attemptId: expected.attemptId };
          return true;
        },
      ),
    },
    client: { publish: vi.fn(async () => '123') },
  };
}

describe('publishXEdition', () => {
  it('publica una sola vez con dos ejecuciones concurrentes', async () => {
    const deps = dependencies();
    await Promise.all([publishXEdition(deps, date), publishXEdition(deps, date)]);
    expect(deps.client.publish).toHaveBeenCalledOnce();
    expect(await deps.store.read()).toMatchObject({ status: 'POSTED', postId: '123' });
  });

  it('deja un resultado incierto en UNKNOWN sin reenviar', async () => {
    const deps = dependencies();
    deps.client.publish.mockRejectedValueOnce(new XRequestError('AMBIGUOUS'));
    await publishXEdition(deps, date);
    await publishXEdition(deps, date);
    expect(deps.client.publish).toHaveBeenCalledOnce();
    expect(await deps.store.read()).toMatchObject({ status: 'UNKNOWN', reason: 'AMBIGUOUS' });
  });

  it('publica una vez que UTC−12 empezó la fecha y la playlist de las 12:30 sigue en el día anterior', async () => {
    const deps = dependencies();
    expect(isPublishedDate(date, getLocalDate(now(), 'Etc/GMT+12'))).toBe(true);
    expect(lastEligibleDate(new Date(date + 'T12:30:00Z'))).toBe('2027-01-01');
    await expect(publishXEdition(deps, date)).resolves.toMatchObject({ status: 'POSTED' });
  });

  it('bloquea una canción que la API todavía no puede publicar', async () => {
    const deps = dependencies();
    const track = await deps.repository.getByDate();
    deps.repository.getByDate.mockResolvedValue({ ...track, description: '' });
    await expect(publishXEdition(deps, date)).resolves.toMatchObject({
      status: 'BLOCKED',
      reason: 'TRACK_NOT_PUBLISHABLE',
    });
    expect(deps.client.publish).not.toHaveBeenCalled();
  });

  it('ni siquiera lee la canción de una fecha futura', async () => {
    const deps = dependencies();
    await publishXEdition(deps, '2027-01-03');
    expect(deps.repository.getByDate).not.toHaveBeenCalled();
    expect(deps.store.reserve).not.toHaveBeenCalled();
  });
});

describe('X sin datos de Spotify (cero persistencia)', () => {
  it('una edición sin datos de Spotify es publicable y el texto solo lleva el enlace propio', async () => {
    const deps = dependencies();
    const preview = await previewXEdition(deps, date);
    expect(preview.ok).toBe(true);
    const text = preview.ok ? preview.text : '';
    expect(text).toContain(`https://daywave.matiasgaleano.dev/tracks/${date}`);
    expect(text).not.toMatch(/spotify/i);
    await publishXEdition(deps, date);
    expect(JSON.stringify(deps.client.publish.mock.calls)).not.toMatch(/spotify/i);
  });
});

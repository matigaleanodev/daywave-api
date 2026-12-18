import { describe, expect, it } from 'vitest';
import { InMemoryEditorialStore } from '../../../src/editorial/store.ts';
import {
  latestReviews,
  listShadowReviews,
  recordShadowReview,
  SHADOW_REVIEW_PARTITION,
  ShadowReviewError,
  type ReviewInput,
} from '../../../src/curator/evaluation/review.ts';
import { recordShadowRun, ShadowWriter } from '../../../src/curator/shadow-store.ts';
import { proposal, run } from './fixtures.ts';

const now = new Date('2027-01-10T12:00:00Z');

async function setup() {
  const store = new InMemoryEditorialStore();
  const writer = new ShadowWriter(store);
  await recordShadowRun(
    store,
    writer,
    run('r1', '2027-02-01', '2027-02-02', '2027-01-09T10:00:00Z'),
    [
      proposal('2027-02-01', 'r1'),
      { ...proposal('2027-02-02', 'r1'), candidate: undefined, status: 'failed' },
    ],
  );
  return { store, writer };
}

const input = (over: Partial<ReviewInput> = {}): ReviewInput => ({
  date: '2027-02-01',
  runId: 'r1',
  actor: 'mati',
  decision: 'approve',
  reason: 'encaja',
  ...over,
});

describe('recordShadowReview', () => {
  it('guarda la revisión de Mati solo en SHADOW#REVIEW, sin tocar el modelo editorial', async () => {
    const { store, writer } = await setup();
    const before = (await store.list('DAY')).length + (await store.list('ENTRY')).length;
    const review = await recordShadowReview(store, writer, input({ surprise: true }), now);
    expect(review).toMatchObject({ actor: 'mati', decision: 'approve', surprise: true });
    const stored = await store.list(SHADOW_REVIEW_PARTITION);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.date).toBe('2027-02-01#r1#2027-01-10T12:00:00.000Z');
    expect((await store.list('DAY')).length + (await store.list('ENTRY')).length).toBe(before);
    expect(await store.list('EVENT#2027')).toHaveLength(0);
    expect(await store.list('VETO')).toHaveLength(0);
  });

  it('un veto en sombra queda como intención y no crea un veto real (J-6)', async () => {
    const { store, writer } = await setup();
    await recordShadowReview(store, writer, input({ decision: 'veto', reason: 'no' }), now);
    expect(await store.list('VETO')).toHaveLength(0);
  });

  it('solo revisa Mati (A-7)', async () => {
    const { store, writer } = await setup();
    await expect(
      recordShadowReview(store, writer, input({ actor: 'system' }), now),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rechaza datos inválidos, propuestas inexistentes y fechas sin candidata', async () => {
    const { store, writer } = await setup();
    await expect(
      recordShadowReview(
        store,
        writer,
        input({ reason: ' ', missedRules: ['F-1'], notesScore: 9 }),
        now,
      ),
    ).rejects.toThrow(/motivo.*F-1.*notesScore/);
    await expect(
      recordShadowReview(store, writer, input({ runId: 'r9' }), now),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      recordShadowReview(store, writer, input({ date: '2027-02-02' }), now),
    ).rejects.toBeInstanceOf(ShadowReviewError);
  });

  it('no guarda datos de Spotify en el motivo', async () => {
    const { store, writer } = await setup();
    await expect(
      recordShadowReview(
        store,
        writer,
        input({ reason: 'ver https://open.spotify.com/track/abc' }),
        now,
      ),
    ).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('revisar otra vez agrega un ítem y cuenta el más reciente', async () => {
    const { store, writer } = await setup();
    await recordShadowReview(store, writer, input({ decision: 'reject', reason: 'no' }), now);
    await recordShadowReview(store, writer, input(), new Date('2027-01-11T12:00:00Z'));
    const all = await listShadowReviews(store, { from: '2027-02-01', to: '2027-02-01' });
    expect(all).toHaveLength(2);
    expect(latestReviews(all).get('2027-02-01#r1')?.decision).toBe('approve');
    expect(await listShadowReviews(store, { from: '2027-02-02', to: '2027-02-28' })).toHaveLength(
      0,
    );
  });
});

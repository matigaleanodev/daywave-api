import { describe, expect, it } from 'vitest';
import {
  activeGuide,
  draftGuide,
  GuideError,
  listGuides,
  normalizeGuide,
  publishGuide,
} from '../../src/curator/guide.ts';
import { InMemoryEditorialStore } from '../../src/editorial/store.ts';
import { GUIDE_MD } from '../support/curator.ts';

const now = () => new Date('2027-01-05T10:00:00Z');
const publish = (store: InMemoryEditorialStore, markdown = GUIDE_MD, extra = {}) =>
  publishGuide(store, { markdown, reason: 'primera guía', actor: 'mati', ...extra }, now);

describe('editorial guide', () => {
  it('only Mati publishes, with a reason', async () => {
    const store = new InMemoryEditorialStore();
    await expect(
      publishGuide(store, { markdown: GUIDE_MD, reason: 'x', actor: 'system' }, now),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(publish(store, GUIDE_MD, { reason: ' ' })).rejects.toBeInstanceOf(GuideError);
    expect(store.snapshot()).toEqual([]);
  });

  it('publishes immutable versions and moves the active pointer', async () => {
    const store = new InMemoryEditorialStore();
    const first = await publish(store);
    expect(first.guide).toMatchObject({ version: 'v1', number: 1, actor: 'mati' });
    const second = await publish(store, `${GUIDE_MD}\n## Precedentes\nÁguas de março.\n`);
    expect(second.guide.version).toBe('v2');
    expect((await activeGuide(store))?.version).toBe('v2');
    const all = await listGuides(store);
    expect(all.map((g) => g.version)).toEqual(['v1', 'v2']);
    expect(all[0]?.markdown).toBe(first.guide.markdown);
  });

  it('republishing the active content changes nothing', async () => {
    const store = new InMemoryEditorialStore();
    await publish(store);
    const before = store.snapshot();
    const again = await publish(store, GUIDE_MD.replace(/\n/g, '\r\n'));
    expect(again.unchanged).toBe(true);
    expect(store.snapshot()).toEqual(before);
  });

  it('dry-run reports the next version without writing', async () => {
    const store = new InMemoryEditorialStore();
    const result = await publish(store, GUIDE_MD, { dryRun: true });
    expect(result).toMatchObject({ dryRun: true, guide: { version: 'v1' } });
    expect(store.snapshot()).toEqual([]);
    expect(await activeGuide(store)).toBeNull();
  });

  it('rejects empty, untitled or Spotify-bearing guides', () => {
    expect(() => draftGuide('  ')).toThrow(GuideError);
    expect(() => draftGuide('sin título')).toThrow(/título/);
    expect(() => draftGuide('# Guía\nhttps://open.spotify.com/track/x')).toThrow(/Spotify/);
  });

  it('drafts are versioned by content', () => {
    expect(draftGuide(GUIDE_MD).version).toMatch(/^draft-[0-9a-f]{8}$/);
    expect(draftGuide(GUIDE_MD).hash).toBe(draftGuide(`${GUIDE_MD}   \n\n`).hash);
    expect(normalizeGuide('# a  \r\nb')).toBe('# a\nb\n');
  });
});

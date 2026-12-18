import { describe, expect, it } from 'vitest';
import { buildCuratorContext, MAX_RUN_DAYS } from '../../src/curator/context.ts';
import { createEphemerisRepository } from '../../src/ephemeris/repository.ts';
import { curatorWorld, guide, seedSchedule } from '../support/curator.ts';

const NOW = new Date('2027-01-05T12:00:00Z');

async function setup() {
  const w = curatorWorld();
  await seedSchedule(w);
  const sources = {
    reader: w.store,
    catalog: w.catalog,
    ephemerides: createEphemerisRepository(w.store),
  };
  const build = (from = '2027-02-10', to = '2027-02-12') =>
    buildCuratorContext(sources, { from, to, guide: guide(), now: NOW });
  return { w, build };
}

describe('curator context', () => {
  it('packs the guide, hard rules and 30 days around the window', async () => {
    const { build } = await setup();
    const context = await build();
    expect(context.targetDates).toEqual(['2027-02-10', '2027-02-11', '2027-02-12']);
    expect(context.guide.version).toMatch(/^draft-/);
    expect(context.rules.version).toBe('policy-1.2');
    expect(context.past.map((s) => [s.date, s.workId])).toEqual([['2027-02-01', 'wrk_1']]);
    expect(context.future.map((s) => [s.date, s.workId])).toEqual([['2027-02-20', 'wrk_3']]);
    expect(context.past[0]).toMatchObject({ title: 'Tema 1', album: 'Disco 1', year: 1990 });
  });

  it('leaves out what is scheduled inside the window', async () => {
    const { build } = await setup();
    const context = await build();
    const songs = [...context.past, ...context.future].map((s) => s.workId);
    expect(songs).not.toContain('wrk_2');
  });

  it('never carries Spotify links or identifiers', async () => {
    const { build } = await setup();
    const text = JSON.stringify(await build());
    expect(text).not.toMatch(/spotify|synth0|trackId/i);
  });

  it('includes verified ephemerides only, vetoes and Mati decisions', async () => {
    const { build } = await setup();
    const context = await build();
    expect(context.ephemerides.map((e) => e.ephemerisId)).toEqual(['eph_verifiedverified']);
    expect(context.vetoes).toEqual([{ scope: 'artist', targetId: 'art_9', name: 'Artista art_9' }]);
    expect(context.decisions.map((d) => d.action)).toContain('approved');
    expect(context.decisions.every((d) => !('principal' in d))).toBe(true);
  });

  it('offers recent approved notes for voice variety', async () => {
    const { build } = await setup();
    const context = await build();
    expect(context.recentNotes).toHaveLength(1);
    expect(context.recentNotes[0]).toMatchObject({ date: '2027-02-01', title: 'Tema 1' });
  });

  it('drops free text that mentions Spotify instead of sending it', async () => {
    const { w, build } = await setup();
    await w.service.setVeto('work', 'wrk_10', true, {
      reason: 'ver https://open.spotify.com/track/abc antes',
    });
    const context = await build();
    expect(JSON.stringify(context)).not.toContain('open.spotify.com');
    const vetoed = context.decisions.find((d) => d.action === 'vetoed' && d.workId === 'wrk_10');
    expect(vetoed).toBeDefined();
    expect(vetoed?.reason).toBeUndefined();
  });

  it('bounds the window', async () => {
    const { build } = await setup();
    await expect(build('2027-02-10', '2027-02-09')).rejects.toBeInstanceOf(RangeError);
    await expect(
      build('2027-02-01', `2027-03-${String(MAX_RUN_DAYS).padStart(2, '0')}`),
    ).rejects.toBeInstanceOf(RangeError);
  });
});

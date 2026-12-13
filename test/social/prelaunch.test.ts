import { describe, expect, it, vi } from 'vitest';
import {
  buildPrelaunchEdition,
  PRELAUNCH_LABEL,
  publishPrelaunch,
} from '../../src/social/prelaunch.ts';
import { InMemoryDistributionStore } from '../../src/social/store.ts';
import { SocialRequestError } from '../../src/social/types.ts';
import { fakeClient, fakeComposer, NOTE_EN } from '../support/social.ts';

const sample = {
  title: 'Sample Song',
  artist: 'Sample Artist',
  album: 'Sample Album',
  releaseYear: 1991,
  note: NOTE_EN,
};
const now = () => new Date('2026-12-20T15:00:00Z');
const noneScheduled = { upcoming: vi.fn(async () => []) };

describe('buildPrelaunchEdition', () => {
  it('arma una edición marcada, sin folio y con su propia clave y enlace', async () => {
    const built = await buildPrelaunchEdition(
      { now, guard: noneScheduled },
      { id: 'daily-format-1', format: 'daily', sample },
    );
    expect(built).toEqual({
      ok: true,
      edition: {
        key: 'pre_daily-format-1',
        kind: 'prelaunch',
        editionDate: '2026-12-20',
        ...sample,
        permalink: 'https://daywave.matiasgaleano.dev/en#prelaunch-daily-format-1',
        prelaunch: { format: 'daily', label: PRELAUNCH_LABEL },
      },
    });
  });

  it('rechaza identificadores que parecen fechas o claves oficiales', async () => {
    for (const id of ['2027-01-01', 'ext_AAAAAAAAAAAA', 'A', 'con espacio', '']) {
      await expect(
        buildPrelaunchEdition({ now, guard: noneScheduled }, { id, format: 'daily', sample }),
      ).resolves.toEqual({ ok: false, reason: 'INVALID_ID' });
    }
  });

  it('nunca usa una canción programada que todavía no se publicó', async () => {
    const guard = {
      upcoming: vi.fn(async () => [{ title: 'Sample  song', artist: 'SAMPLE ARTIST' }]),
    };
    await expect(
      buildPrelaunchEdition({ now, guard }, { id: 'leak-1', format: 'daily', sample }),
    ).resolves.toEqual({ ok: false, reason: 'SAMPLE_IS_SCHEDULED' });
  });

  it('exige una nota en inglés válida', async () => {
    await expect(
      buildPrelaunchEdition(
        { now, guard: noneScheduled },
        { id: 'short-1', format: 'extra', sample: { ...sample, note: 'Too short.' } },
      ),
    ).resolves.toEqual({ ok: false, reason: 'INVALID_ENGLISH_NOTE' });
  });
});

describe('publishPrelaunch', () => {
  async function edition() {
    const built = await buildPrelaunchEdition(
      { now, guard: noneScheduled },
      { id: 'channels-1', format: 'daily', sample },
    );
    if (!built.ok) throw new Error('fixture');
    return built.edition;
  }

  it('publica en cada canal pedido, aislado, y solo en el registro de prelanzamiento', async () => {
    const store = new InMemoryDistributionStore();
    const threads = fakeClient('threads').next(() => {
      throw new SocialRequestError('AUTH', { beforeWrite: true, status: 190 });
    });
    const facebook = fakeClient('facebook');
    const results = await publishPrelaunch(
      { now, store, composer: fakeComposer() },
      [threads, facebook],
      await edition(),
    );
    expect(results.map((r) => [r.channel, r.status])).toEqual([
      ['threads', 'RETRYABLE'],
      ['facebook', 'POSTED'],
    ]);
    expect(facebook.published[0]?.text).toContain(PRELAUNCH_LABEL);
    expect(await store.list('official')).toEqual([]);
    expect(await store.list('prelaunch')).toHaveLength(2);
  });

  it('repetir la prueba no duplica la publicación', async () => {
    const store = new InMemoryDistributionStore();
    const facebook = fakeClient('facebook');
    const deps = { now, store, composer: fakeComposer() };
    await publishPrelaunch(deps, [facebook], await edition());
    await publishPrelaunch(deps, [facebook], await edition());
    expect(facebook.publishCalls).toBe(1);
  });
});

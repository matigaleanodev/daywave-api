import { describe, expect, it } from 'vitest';
import { EditorialError } from '../../src/editorial/service.ts';
import { VERIFIED, work, world } from '../support/editorial.ts';
import {
  expectNoSpotify,
  fakeSpotifyId,
  fakeSpotifyUri,
  fakeSpotifyUrl,
} from '../support/spotify-free.ts';

const DATE = '2027-02-01';
const code = (expected: string) => expect.objectContaining({ code: expected }) as unknown as Error;
const linkOf = async (w: ReturnType<typeof world>, recordingId = 'rec_1') =>
  (await w.store.get('LINK', `spotify#${recordingId}`))?.data as Record<string, unknown>;
const events = async (w: ReturnType<typeof world>) =>
  (await Promise.all(['2026', '2027'].map((y) => w.store.list(`EVENT#${y}`)))).flat();

describe('identificación propia (link) sin datos de Spotify', () => {
  it('guarda solo la identificación propia y el evento lleva solo identificación y tolerancias', async () => {
    const w = world([work(1)]);
    await w.service.link('rec_1', VERIFIED);
    expect(await linkOf(w)).toEqual({ identification: 'verified', linkedAt: expect.any(String) });
    await w.service.link('rec_1', {
      identification: 'accepted',
      tolerate: ['title-mismatch', 'other-version', 'other-version'],
    });
    expect(await linkOf(w)).toEqual({
      identification: 'accepted',
      tolerate: ['other-version', 'title-mismatch'],
      linkedAt: expect.any(String),
    });
    const linked = (await events(w))
      .map((item) => item.data as { action: string; before?: unknown; after?: unknown })
      .filter((event) => event.action === 'linked');
    expect(linked.map(({ before, after }) => ({ before, after }))).toEqual([
      { before: undefined, after: { identification: 'verified', tolerate: [] } },
      {
        before: { identification: 'verified', tolerate: [] },
        after: { identification: 'accepted', tolerate: ['other-version', 'title-mismatch'] },
      },
    ]);
    expectNoSpotify(w.store.snapshot());
  });

  it.each([
    ['un ID de pista', fakeSpotifyId(1)],
    ['una URL', fakeSpotifyUrl(1)],
    ['una URI', fakeSpotifyUri(1)],
    ['un objeto con trackId', { identification: 'verified', trackId: fakeSpotifyId(1) }],
    ['un objeto con url', { identification: 'verified', url: fakeSpotifyUrl(1) }],
    ['un objeto con spotifyTrackId', { identification: 'verified', spotifyTrackId: 'a' }],
  ])('rechaza %s citando la política y no escribe nada', async (_name, input) => {
    const w = world([work(1)]);
    const before = w.store.snapshot();
    const error = (await w.service.link('rec_1', input as never).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(EditorialError);
    expect((error as EditorialError).code).toBe('INVALID');
    expect(error.message).toMatch(/cero persistencia/);
    expect(w.store.snapshot()).toEqual(before);
  });

  it.each([
    [{ identification: 'verified', tolerate: ['other-version'] }, /verified no admite/],
    [{ identification: 'accepted' }, /al menos una tolerancia/],
    [{ identification: 'accepted', tolerate: [] }, /al menos una tolerancia/],
    [{ identification: 'accepted', tolerate: ['artist-mismatch'] }, /no admitidas/],
    [{ identification: 'accepted', tolerate: ['not-playable'] }, /no admitidas/],
    [{ identification: 'linked' }, /verified o accepted/],
  ])('valida la identificación %j', async (input, message) => {
    const w = world([work(1)]);
    await expect(w.service.link('rec_1', input as never)).rejects.toThrow(message);
    expect(await linkOf(w)).toBeUndefined();
  });

  it('la misma identificación conserva la disponibilidad; otra la reinicia', async () => {
    const w = world([work(1)]);
    await w.service.link('rec_1', VERIFIED);
    const item = (await w.store.get('LINK', 'spotify#rec_1'))!;
    const availability = { status: 'ok', negatives: 0, attempts: 0 };
    await w.store.transact([
      { type: 'put', item: { ...item, data: { ...(item.data as object), availability } } },
    ]);
    await w.service.link('rec_1', VERIFIED);
    expect((await linkOf(w)).availability).toEqual(availability);
    await w.service.link('rec_1', { identification: 'accepted', tolerate: ['duration-unknown'] });
    expect((await linkOf(w)).availability).toBeUndefined();
  });

  it('cambiar la identificación de una fecha visible exige override y motivo', async () => {
    const w = world([work(1)]);
    await w.service.assign('2027-01-01', await w.approved(1));
    w.clock.now = new Date('2026-12-31T10:00:00Z');
    const accepted = { identification: 'accepted', tolerate: ['other-version'] } as const;
    await expect(w.service.link('rec_1', accepted)).rejects.toEqual(code('ALREADY_VISIBLE'));
    await expect(w.service.link('rec_1', accepted, {}, { override: true })).rejects.toEqual(
      code('ALREADY_VISIBLE'),
    );
    await w.service.link('rec_1', accepted, { reason: 'versión aprobada' }, { override: true });
    expect(await linkOf(w)).toMatchObject(accepted);
  });

  it('un LINK legado con trackId y url se tolera y nunca se copia', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1, { link: false });
    const legacy = {
      trackId: fakeSpotifyId(7),
      url: fakeSpotifyUrl(7),
      linkedAt: '2026-12-01T00:00:00.000Z',
      availability: { trackId: fakeSpotifyId(7), status: 'ok', negatives: 0, attempts: 0 },
    };
    await w.store.transact([
      { type: 'put', item: { pk: 'LINK', date: 'spotify#rec_1', version: 1, data: legacy } },
    ]);
    // Se lee como identificado: la fecha se proyecta sin nada del ítem legado.
    const assigned = await w.service.assign(DATE, id);
    expect(assigned.publication?.[0]).toMatchObject({ published: true, pending: [] });
    expectNoSpotify(await w.projected(), fakeSpotifyId(7));
    await w.service.link('rec_1', VERIFIED);
    expect(await linkOf(w)).toEqual({ identification: 'verified', linkedAt: expect.any(String) });
    const linked = (await events(w)).filter(
      (item) => (item.data as { action: string }).action === 'linked',
    );
    expectNoSpotify(linked, fakeSpotifyId(7));
  });
});

describe('proyección TRACK sin datos de Spotify', () => {
  it('la proyección y el evento published conservan workId y recordingId y nada de Spotify', async () => {
    const w = world([work(1)]);
    await w.service.assign(DATE, await w.approved(1));
    const [track] = await w.projected();
    expect(track).toMatchObject({ workId: 'wrk_1', recordingId: 'rec_1', title: 'Tema 1' });
    expectNoSpotify(track);
    const published = (await events(w)).filter(
      (item) => (item.data as { action: string }).action === 'published',
    );
    expect(published).toHaveLength(1);
    expectNoSpotify(published);
  });

  it('reproyecta una TRACK legada sin sus campos de Spotify y no los copia al historial', async () => {
    const w = world([work(1)]);
    await w.service.assign(DATE, await w.approved(1));
    const [current] = await w.store.list('TRACK');
    await w.store.transact([
      {
        type: 'put',
        item: {
          ...current!,
          spotifyTrackId: fakeSpotifyId(3),
          spotifyUrl: fakeSpotifyUrl(3),
          coverUrl: 'https://i.scdn.co/image/synthetic',
        },
      },
    ]);
    await w.service.revalidate();
    expectNoSpotify(await w.store.list('TRACK'), fakeSpotifyId(3));
    expectNoSpotify(await events(w), fakeSpotifyId(3));
  });
});

describe('enlace inexistente', () => {
  it('sin LINK la fecha queda pendiente', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1, { link: false });
    await expect(w.service.assign(DATE, id)).resolves.toMatchObject({
      publication: [{ pending: ['sin-enlace-de-spotify'] }],
    });
    await expect(w.service.link('rec_9', VERIFIED)).rejects.toEqual(code('NOT_FOUND'));
  });
});

describe('detección de referencias de Spotify en textos libres', () => {
  it('un motivo que menciona Spotify no se confunde con una URI', async () => {
    const { containsLegacyReference } = await import('../../src/editorial/identification.ts');
    expect(
      containsLegacyReference({ identification: 'verified', reason: 'Spotify: versión remaster' }),
    ).toBe(false);
    expect(
      containsLegacyReference({
        identification: 'verified',
        reason: `spotify:track:${'x'.repeat(22)}`,
      }),
    ).toBe(true);
  });
});

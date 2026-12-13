import { describe, expect, it } from 'vitest';
import { createDynamoDistributionStore } from '../src/social/dynamo-store.ts';
import { publishToChannel } from '../src/social/distribute.ts';
import { RECONCILE_WAIT_MS } from '../src/social/reconcile.ts';
import { distributeDue } from '../src/social/run.ts';
import { SocialRequestError } from '../src/social/types.ts';
import { fakeClient, fakeComposer, NOTE_EN, socialEdition } from '../test/support/social.ts';
import { createDocClient, snapshotTable } from './support/aws.ts';
import { track, useTables } from './support/fixtures.ts';

const newTable = useTables();
const at = '2027-01-02T13:00:00.000Z';

describe('registro DIST en DynamoDB Local', () => {
  it('una sola reserva gana entre clientes y cada canal publica una vez', async () => {
    const { client, tableName } = await newTable();
    const second = createDocClient();
    try {
      const composer = fakeComposer();
      const instagram = fakeClient('instagram');
      const deps = { now: () => new Date(at), composer };
      const a = { ...deps, store: createDynamoDistributionStore(client, tableName) };
      const b = { ...deps, store: createDynamoDistributionStore(second, tableName) };
      const results = await Promise.all([
        publishToChannel(a, instagram, socialEdition(), 'official'),
        publishToChannel(b, instagram, socialEdition(), 'official'),
        publishToChannel(a, instagram, socialEdition(), 'official'),
      ]);
      expect(instagram.publishCalls).toBe(1);
      expect(results.filter((r) => r.status === 'POSTED')).toHaveLength(1);
      expect(await snapshotTable(client, tableName)).toMatchObject([
        {
          pk: 'DIST',
          date: '2027-01-02#instagram',
          editionKey: '2027-01-02',
          channel: 'instagram',
          status: 'POSTED',
          postId: 'instagram-1',
          attempts: 1,
          createdAt: at,
        },
      ]);
    } finally {
      second.destroy();
    }
  });

  it('un ambiguo se reconcilia sin duplicar y un fallo deja aislado al canal', async () => {
    const { client, tableName } = await newTable();
    let now = new Date(at);
    const store = createDynamoDistributionStore(client, tableName);
    const clients = [
      fakeClient('instagram'),
      fakeClient('threads'),
      fakeClient('facebook'),
    ] as const;
    clients[0].next((post) => {
      clients[0].land(post);
      throw new SocialRequestError('AMBIGUOUS', { status: 504 });
    });
    clients[1].next(() => {
      throw new SocialRequestError('RATE_LIMIT', {
        status: 429,
        beforeWrite: true,
        retryAt: Date.parse('2027-01-02T13:10:00Z') / 1000,
      });
    });
    const deps = {
      now: () => now,
      store,
      composer: fakeComposer(),
      repository: {
        getByDate: async (date: string) => track(date, 1, { descriptionEn: NOTE_EN }),
      },
      extras: { listExtras: async () => [] },
      clients: [...clients],
    };
    const first = await distributeDue(deps);
    expect(first.map((r) => r.status)).toEqual(['UNKNOWN', 'RETRYABLE', 'POSTED']);

    now = new Date(now.getTime() + RECONCILE_WAIT_MS);
    const second = await distributeDue(deps);
    expect(second.map((r) => r.status)).toEqual(['POSTED', 'POSTED', 'POSTED']);
    expect(clients.map((c) => c.published.length)).toEqual([1, 1, 1]);
    expect(clients.map((c) => c.publishCalls)).toEqual([1, 2, 1]);
    const items = await snapshotTable(client, tableName);
    expect(items.map((i) => [i.date, i.status, i.attempts])).toEqual([
      ['2027-01-02#facebook', 'POSTED', 1],
      ['2027-01-02#instagram', 'POSTED', 1],
      ['2027-01-02#threads', 'POSTED', 2],
    ]);
    expect(items.every((i) => i.pk === 'DIST')).toBe(true);
  });

  it('las pruebas de prelanzamiento viven en DISTPRE y no tocan DIST', async () => {
    const { client, tableName } = await newTable();
    const store = createDynamoDistributionStore(client, tableName);
    const deps = { now: () => new Date(at), store, composer: fakeComposer() };
    const edition = socialEdition({
      key: 'pre_check-1',
      kind: 'prelaunch',
      folio: undefined,
      prelaunch: { format: 'daily', label: 'Daywave prelaunch test' },
    });
    await publishToChannel(deps, fakeClient('threads'), edition, 'prelaunch');
    expect(await store.list('official')).toEqual([]);
    expect(await store.list('prelaunch')).toMatchObject([
      { ref: { scope: 'prelaunch', key: 'pre_check-1', channel: 'threads' }, status: 'POSTED' },
    ]);
  });

  it('un bloqueo local corregido se reserva una sola vez', async () => {
    const { client, tableName } = await newTable();
    const store = createDynamoDistributionStore(client, tableName);
    const composer = fakeComposer();
    const compose = composer.compose.bind(composer);
    composer.compose = () => Promise.resolve({ ok: false, reason: 'TOO_LONG' });
    const facebook = fakeClient('facebook');
    const deps = { now: () => new Date(at), store, composer };
    await publishToChannel(deps, facebook, socialEdition(), 'official');
    composer.compose = compose;
    const other = { ...deps, store: createDynamoDistributionStore(createDocClient(), tableName) };
    await Promise.all([
      publishToChannel(deps, facebook, socialEdition(), 'official'),
      publishToChannel(other, facebook, socialEdition(), 'official'),
    ]);
    expect(facebook.publishCalls).toBe(1);
    expect(
      await store.read({ scope: 'official', key: '2027-01-02', channel: 'facebook' }),
    ).toMatchObject({
      status: 'POSTED',
      attempts: 2,
    });
  });
});

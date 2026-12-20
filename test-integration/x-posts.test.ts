import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { createDynamoXPostStore } from '../src/x-posts/dynamo-store.ts';
import { xEditionUrl } from '../src/x-posts/post-text.ts';
import { publishXEdition } from '../src/x-posts/publish.ts';
import { reconcileXEdition } from '../src/x-posts/reconcile.ts';
import { XRequestError } from '../src/x-posts/x-client.ts';
import { createDocClient, interceptSend, snapshotTable } from './support/aws.ts';
import { DESCRIPTION, useTables } from './support/fixtures.ts';

const newTable = useTables();
const date = '2027-01-02';
const at = date + 'T12:00:00.000Z';
const now = () => new Date(at);
const later = () => new Date(date + 'T12:16:00Z');
const repository = {
  getByDate: async () => ({
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    releaseYear: 1995,
    date,
    selectionCriterion: 'manual',
    createdAt: '2026-12-01T00:00:00Z',
    description: DESCRIPTION,
    descriptionEn: 'We picked this song for its patient, unhurried rhythm.',
  }),
};

describe('estado de X en DynamoDB Local', () => {
  it('una sola reserva gana entre clientes y la publicación persiste una vez', async () => {
    const { client, tableName } = await newTable();
    const second = createDocClient();
    try {
      const store = createDynamoXPostStore(client, tableName);
      const other = createDynamoXPostStore(second, tableName);
      const publish = vi.fn(async () => '123');
      const deps = { now, repository, store, client: { publish } };
      await Promise.all([
        publishXEdition(deps, date),
        publishXEdition({ ...deps, store: other }, date),
      ]);
      await publishXEdition(deps, date);
      expect(publish).toHaveBeenCalledOnce();
      expect(await other.read(date)).toMatchObject({ status: 'POSTED', postId: '123' });
      expect(await snapshotTable(client, tableName)).toMatchObject([
        { pk: 'xpost', date, attempts: 1, createdAt: at },
      ]);
    } finally {
      second.destroy();
    }
  });

  it('revalida un bloqueo editorial corregido y reserva solo una vez', async () => {
    const { client, tableName } = await newTable();
    const store = createDynamoXPostStore(client, tableName);
    const publish = vi.fn(async () => '125');
    const getByDate = vi.fn(repository.getByDate).mockResolvedValueOnce({
      ...(await repository.getByDate()),
      descriptionEn: '',
    });
    const deps = { now, repository: { getByDate }, store, client: { publish } };
    await publishXEdition(deps, date);
    expect(await store.read(date)).toMatchObject({ status: 'BLOCKED' });
    expect(publish).not.toHaveBeenCalled();
    await Promise.all([publishXEdition(deps, date), publishXEdition(deps, date)]);
    expect(publish).toHaveBeenCalledOnce();
    expect(await store.read(date)).toMatchObject({ status: 'POSTED', postId: '125' });
  });

  it('adopta la publicación si X responde pero falla la escritura del estado', async () => {
    const { client, tableName } = await newTable();
    let failFinish = true;
    interceptSend(client, (command) => {
      if (
        failFinish &&
        command instanceof UpdateCommand &&
        command.input.ExpressionAttributeValues?.[':nextStatus'] === 'POSTED'
      ) {
        failFinish = false;
        throw new Error('simulated persistence failure');
      }
    });
    const store = createDynamoXPostStore(client, tableName);
    const publish = vi.fn(async () => '123');
    const deps = { now, repository, store, client: { publish } };
    await expect(publishXEdition(deps, date)).rejects.toThrow('simulated persistence failure');
    expect(await store.read(date)).toMatchObject({ status: 'POSTING' });
    await publishXEdition(deps, date);
    const ownPosts = vi.fn(async () => ({
      posts: [{ id: '123', entities: { urls: [{ expanded_url: xEditionUrl(date) }] } }],
      nextToken: undefined,
    }));
    await reconcileXEdition({ now: later, store, client: { ownPosts } }, date);
    expect(await store.read(date)).toMatchObject({ status: 'POSTED', postId: '123' });
    await publishXEdition(deps, date);
    expect(publish).toHaveBeenCalledOnce();
  });

  it('un POST incierto solo se reenvía tras reconciliar y completa un único reintento', async () => {
    const { client, tableName } = await newTable();
    const store = createDynamoXPostStore(client, tableName);
    const publish = vi.fn(async () => '124').mockRejectedValueOnce(new XRequestError('AMBIGUOUS'));
    const deps = { now, repository, store, client: { publish } };
    await publishXEdition(deps, date);
    expect(await store.read(date)).toMatchObject({ status: 'UNKNOWN' });
    await publishXEdition(deps, date);
    expect(publish).toHaveBeenCalledOnce();
    const ownPosts = vi.fn(async () => ({ posts: [], nextToken: undefined }));
    await reconcileXEdition({ now, store, client: { ownPosts } }, date);
    expect(ownPosts).not.toHaveBeenCalled();
    await reconcileXEdition({ now: later, store, client: { ownPosts } }, date);
    expect(await store.read(date)).toMatchObject({ status: 'RETRYABLE' });
    const retry = { ...deps, now: later };
    await Promise.all([publishXEdition(retry, date), publishXEdition(retry, date)]);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(await snapshotTable(client, tableName)).toMatchObject([
      { pk: 'xpost', status: 'POSTED', postId: '124', attempts: 2 },
    ]);
  });
});

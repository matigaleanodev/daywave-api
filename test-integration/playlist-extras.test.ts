import { PutCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';
import { createExtraReader } from '../src/editorial/extra-reader.ts';
import { DynamoPlaylistState } from '../src/playlist/dynamo-state.ts';
import { createExtraPlaylistSource, type PlaylistExtra } from '../src/playlist/extras.ts';
import type { ResolveEdition } from '../src/playlist/resolve-edition.ts';
import { syncPlaylists } from '../src/playlist/sync.ts';
import type { SpotifyPlaylistClient } from '../src/spotify/playlist-client.ts';
import { InMemoryTrackRepository } from '../src/tracks/in-memory-repository.ts';
import { edition, SPOTIFY_TRACE, trackId as spotifyId } from '../test/playlist/support.ts';
import { allowLegacySpotifyData } from './support/aws.ts';
import { useTables } from './support/fixtures.ts';

/** Ordinarias con grabación propia `r<n>`; el resolvedor simulado nunca llama a Spotify. */
const track = (date: string, n: number) => edition(date, n);

const newTable = useTables();
const PL = 'pl-synthetic-2027';

/** Spotify sintético: la playlist vive en memoria; nunca hay llamadas reales. */
function syntheticPlaylists(initial: (string | null)[] = []) {
  const items = [...initial];
  const client = {
    findOwnedByName: vi.fn(() => Promise.resolve({ id: PL, url: `https://example.invalid/${PL}` })),
    create: vi.fn(),
    listItems: vi.fn(() => Promise.resolve([...items])),
    addTracks: vi.fn(
      (_id: string, ids: readonly string[], position?: number, guard?: (n: number) => void) => {
        guard?.(0);
        items.splice(position ?? items.length, 0, ...ids);
        return Promise.resolve();
      },
    ),
  };
  return { client: client as unknown as SpotifyPlaylistClient, items, spies: client };
}

const extra = (date: string, id: string, publishAt: string, n: number): PlaylistExtra => ({
  date,
  id,
  publishAt,
  workId: `wrk_${n}`,
  recordingId: `rec_${n}`,
});

/** `r<n>` (ordinaria) resuelve a la pista sintética `n`; `rec_<n>` (extraordinaria) a `900 + n`. */
const resolveEdition: ResolveEdition = ({ recordingId }) =>
  Promise.resolve({
    kind: 'available',
    trackId: recordingId.startsWith('rec_')
      ? spotifyId(900 + Number(recordingId.slice(4)))
      : spotifyId(Number(recordingId.slice(1))),
  });

/** Lo que quedó guardado en la partición del estado, tal cual está en la tabla. */
async function rawSynced(client: DynamoDBDocumentClient, tableName: string) {
  const { Items = [] } = await client.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': 'PLAYLIST#2027' },
    }),
  );
  return Items;
}

describe('playlist con extraordinarias sobre DynamoDB Local', () => {
  it('ordinaria y extraordinarias de la misma fecha conviven en el estado sin pisarse', async () => {
    const { client, tableName } = await newTable();
    const state = new DynamoPlaylistState(client, tableName);
    const entries = [
      { date: '2027-01-02', syncedAt: 's', origin: 'added' as const },
      { date: '2027-01-02', extraId: 'ext_AAAAAAAAAAAA', syncedAt: 's', origin: 'added' as const },
      {
        date: '2027-01-02',
        extraId: 'ext_BBBBBBBBBBBB',
        syncedAt: 's',
        origin: 'adopted' as const,
      },
    ];

    await state.markSynced(2027, entries);
    await state.markSynced(2027, entries); // idempotente

    const synced = await state.listSynced(2027);
    expect(synced).toHaveLength(3);
    expect(synced).toEqual(expect.arrayContaining(entries));
  });

  it('un registro legado con datos de Spotify se lee sin ellos y al reescribirlo sale limpio', async () => {
    const { client, tableName } = await newTable();
    const state = new DynamoPlaylistState(client, tableName);
    await client.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          pk: 'PLAYLIST#2027',
          date: '2027-01-01',
          spotifyTrackId: spotifyId(1),
          syncedAt: 's',
          origin: 'added',
          leftovers: [{ spotifyTrackId: spotifyId(2), origin: 'adopted' }],
        },
      }),
    );

    expect(await state.listSynced(2027)).toEqual([
      { date: '2027-01-01', syncedAt: 's', origin: 'added' },
    ]);
    await state.markSynced(2027, await state.listSynced(2027));
    const raw = await rawSynced(client, tableName);
    expect(raw).toEqual([
      { pk: 'PLAYLIST#2027', date: '2027-01-01', syncedAt: 's', origin: 'added' },
    ]);
  });

  it('sincroniza dos veces sin duplicar y deja la extraordinaria después de su ordinaria', async () => {
    const { client, tableName } = await newTable();
    const state = new DynamoPlaylistState(client, tableName);
    const manual = spotifyId(500);
    const playlists = syntheticPlaylists([manual, spotifyId(1)]);
    const deps = {
      tracks: new InMemoryTrackRepository([
        track('2027-01-01', 1),
        track('2027-01-02', 2),
        track('2027-01-03', 3),
      ]),
      extras: {
        listForPlaylist: () =>
          Promise.resolve([
            extra('2027-01-02', 'ext_BBBBBBBBBBBB', '2027-01-02T20:00:00.000Z', 2),
            extra('2027-01-02', 'ext_AAAAAAAAAAAA', '2027-01-02T09:00:00.000Z', 1),
            // Fecha todavía no elegible con este reloj.
            extra('2027-01-03', 'ext_CCCCCCCCCCCC', '2027-01-03T09:00:00.000Z', 3),
          ]),
      },
      state,
      playlists: playlists.client,
      resolveEdition,
      now: () => new Date('2027-01-04T11:00:00Z'), // última elegible: 2027-01-02
    };

    await syncPlaylists(deps);
    playlists.spies.addTracks.mockClear();
    const second = await syncPlaylists(deps);

    expect(playlists.items).toEqual([
      manual,
      spotifyId(1),
      spotifyId(2),
      spotifyId(901),
      spotifyId(902),
    ]);
    expect(second.years).toEqual([]);
    expect(playlists.spies.addTracks).not.toHaveBeenCalled();
    const synced = await state.listSynced(2027);
    expect(synced.map((entry) => entry.extraId ?? entry.date).sort()).toEqual([
      '2027-01-01',
      '2027-01-02',
      'ext_AAAAAAAAAAAA',
      'ext_BBBBBBBBBBBB',
    ]);
    // Cero persistencia: la tabla no guarda ningún ID ni URL de pista.
    expect(JSON.stringify(await rawSynced(client, tableName))).not.toMatch(SPOTIFY_TRACE);
  });

  it('lee las extraordinarias guardadas en EXTRA con el lector del dominio y las agrega', async () => {
    const { client, tableName } = await newTable();
    // Siembra registros legados a propósito: el control de cero persistencia no revisa esta tabla.
    allowLegacySpotifyData(tableName);
    const stored = (id: string, editionDate: string, publishAt: string, n: number) => ({
      pk: 'EXTRA',
      date: `${editionDate}#${id}`,
      version: 1,
      id,
      editionDate,
      publishAt,
      title: `Extra ${n}`,
      artist: `Artist ${n}`,
      album: 'Album',
      releaseYear: 1991,
      // Campos legados de Spotify en el registro guardado: la playlist no los lee.
      spotifyTrackId: spotifyId(900 + n),
      spotifyUrl: `https://open.spotify.com/track/${spotifyId(900 + n)}`,
      description: 'Nota en español.',
      descriptionEn: 'English note.',
      createdAt: '2027-01-01T00:00:00.000Z',
      workId: `wrk_${n}`,
      recordingId: `rec_${n}`,
      artistId: `art_${n}`,
      approvedAt: '2027-01-01T00:00:00.000Z',
      rulesVersion: '1.2',
      request: { reason: 'motivo interno', actor: 'mati', requestId: `r${n}`, eventId: `e${n}` },
    });
    for (const item of [
      stored('ext_AAAAAAAAAAAA', '2027-01-01', '2027-01-01T18:00:00.000Z', 1),
      stored('ext_BBBBBBBBBBBB', '2027-01-05', '2027-01-05T18:00:00.000Z', 2), // futura
    ]) {
      await client.send(new PutCommand({ TableName: tableName, Item: item }));
    }
    const playlists = syntheticPlaylists();

    await syncPlaylists({
      tracks: new InMemoryTrackRepository([track('2027-01-01', 1), track('2027-01-02', 2)]),
      extras: createExtraPlaylistSource(
        createExtraReader(new DynamoEditorialStore(client, tableName)),
      ),
      state: new DynamoPlaylistState(client, tableName),
      playlists: playlists.client,
      resolveEdition,
      now: () => new Date('2027-01-03T12:00:00Z'),
    });

    expect(playlists.items).toEqual([spotifyId(1), spotifyId(901), spotifyId(2)]);
  });
});

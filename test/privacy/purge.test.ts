import { ThrottlingException } from '@aws-sdk/client-dynamodb';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { exitCodeOf, planItem, runPurge, safeKey } from '../../src/privacy/purge.ts';
import { findSpotifyData, REDACTION_MARK } from '../../src/privacy/spotify-data.ts';
import { fakeTable } from './fake-table.ts';
import {
  artistNameKey,
  cleanTrack,
  distribution,
  entryWithUrl,
  idClaim,
  legacyExtra,
  legacyItems,
  legacyLink,
  legacyLinkWithoutAvailability,
  legacyTrack,
  linkedEvent,
  linkRequest,
  NOW,
  ownEvent,
  ownLink,
  ownPlaylist,
  playlistEntry,
  publishedEvent,
  recordingClaim,
  shadowRun,
  trackId,
  without,
} from './fixtures.ts';

const now = () => NOW;
const noSleep = () => Promise.resolve();
const untouched = [
  cleanTrack,
  ownLink,
  ownEvent,
  ownPlaylist,
  recordingClaim,
  artistNameKey,
  distribution,
  shadowRun,
];

describe('runPurge: ensayo', () => {
  it('lista por partición ítems y rutas sin escribir nada', async () => {
    const table = fakeTable(legacyItems, { pageSize: 4 });
    const report = await runPurge(table.client, 't', { mode: 'dry-run', now });

    expect(table.writes()).toEqual([]);
    expect(table.all()).toEqual(expect.arrayContaining(legacyItems));
    expect(report.scanned).toBe(legacyItems.length);
    expect(report.found).toBe(10);
    expect(report.applied).toBe(0);
    expect(report.partitions).toEqual({
      TRACK: {
        items: 1,
        fix: 1,
        delete: 0,
        manual: 0,
        paths: { spotifyTrackId: 1, spotifyUrl: 1, coverUrl: 1, spotifyArtistId: 1 },
      },
      EXTRA: {
        items: 1,
        fix: 1,
        delete: 0,
        manual: 0,
        paths: { spotifyTrackId: 1, spotifyUrl: 1 },
      },
      LINK: {
        items: 2,
        fix: 2,
        delete: 0,
        manual: 0,
        paths: {
          'data.trackId': 2,
          'data.url': 2,
          'data.availability.trackId': 1,
          'data.availability': 1,
          'data.identification': 2,
        },
      },
      'EVENT#2026': {
        items: 2,
        fix: 2,
        delete: 0,
        manual: 0,
        paths: {
          'data.before.spotifyTrackId': 1,
          'data.before.spotifyUrl': 1,
          'data.before.coverUrl': 1,
          'data.before.spotifyArtistId': 1,
          'data.after.spotifyTrackId': 1,
          'data.after.spotifyUrl': 1,
          'data.after.coverUrl': 1,
          'data.after.spotifyArtistId': 1,
          'data.before': 1,
          'data.after': 1,
        },
      },
      REQ: {
        items: 1,
        fix: 1,
        delete: 0,
        manual: 0,
        paths: { 'data.result.data.trackId': 1, 'data.result.data.url': 1 },
      },
      'PLAYLIST#2027': {
        items: 1,
        fix: 1,
        delete: 0,
        manual: 0,
        paths: { spotifyTrackId: 1, leftovers: 1 },
      },
      CLAIM: { items: 1, fix: 0, delete: 1, manual: 0, paths: { date: 1 } },
      ARTIST: { items: 1, fix: 0, delete: 1, manual: 0, paths: { date: 1 } },
    });
    expect(exitCodeOf(report)).toBe(0);
  });
});

describe('runPurge: escritura', () => {
  it('deja todo sin datos de Spotify y conserva lo propio', async () => {
    const table = fakeTable(legacyItems, { pageSize: 3 });
    const report = await runPurge(table.client, 't', { mode: 'write', now });

    expect(report.applied).toBe(10);
    expect(report.manual).toEqual([]);
    expect(report.conflicts).toEqual([]);
    expect(exitCodeOf(report)).toBe(0);
    for (const item of table.all()) expect(findSpotifyData(item)).toEqual([]);
    for (const item of untouched) expect(table.get(item.pk, item.date)).toEqual(item);

    const track = without(
      legacyTrack,
      'spotifyTrackId',
      'spotifyUrl',
      'coverUrl',
      'spotifyArtistId',
    );
    expect(table.get('TRACK', legacyTrack.date)).toEqual(track);
    const extra = without(legacyExtra, 'spotifyTrackId', 'spotifyUrl');
    expect(table.get('EXTRA', legacyExtra.date)).toEqual({ ...extra, version: 2 });

    // Enlace legado → forma propia; la disponibilidad atada al ID queda desconocida (ausente).
    expect(table.get('LINK', legacyLink.date)).toEqual({
      pk: 'LINK',
      date: legacyLink.date,
      version: 4,
      data: { identification: 'verified', linkedAt: legacyLink.data.linkedAt },
    });
    expect(table.get('LINK', legacyLinkWithoutAvailability.date)?.data).toEqual({
      identification: 'verified',
      linkedAt: legacyLinkWithoutAvailability.data.linkedAt,
    });

    const published = table.get('EVENT#2026', publishedEvent.date)!;
    expect(published[REDACTION_MARK]).toBe(NOW.toISOString());
    expect(published.version).toBe(2);
    expect((published.data as { before: { title: string } }).before.title).toBe(
      'Fixture Previous Song',
    );
    const linked = table.get('EVENT#2026', linkedEvent.date)!;
    expect(linked.data).toEqual({
      id: linkedEvent.data.id,
      at: linkedEvent.data.at,
      actor: 'mati',
      action: 'linked',
      requestId: linkedEvent.data.requestId,
      workId: linkedEvent.data.workId,
      rulesVersion: 'policy-1.2',
    });

    const request = table.get('REQ', linkRequest.date)!;
    expect(request[REDACTION_MARK]).toBe(NOW.toISOString());
    expect(request.data).toEqual({
      ...linkRequest.data,
      result: { ...linkRequest.data.result, data: { linkedAt: '2026-12-06T10:00:00.000Z' } },
    });

    expect(table.get('PLAYLIST#2027', playlistEntry.date)).toEqual({
      pk: 'PLAYLIST#2027',
      date: playlistEntry.date,
      syncedAt: playlistEntry.syncedAt,
      origin: 'added',
    });
    expect(table.get('CLAIM', idClaim.date)).toBeUndefined();
    expect(table.get('ARTIST', `id#${'a'.repeat(21)}1`)).toBeUndefined();
  });

  it('es idempotente: una segunda corrida no escribe y la verificación pasa', async () => {
    const table = fakeTable(legacyItems);
    await runPurge(table.client, 't', { mode: 'write', now });
    const snapshot = structuredClone(table.all());
    const writesBefore = table.writes().length;

    const again = await runPurge(table.client, 't', { mode: 'write', now: () => new Date() });
    expect(again.found).toBe(0);
    expect(again.applied).toBe(0);
    expect(table.writes()).toHaveLength(writesBefore);
    expect(table.all()).toEqual(snapshot);

    const verify = await runPurge(table.client, 't', { mode: 'verify' });
    expect(verify.found).toBe(0);
    expect(exitCodeOf(verify)).toBe(0);
  });

  it('la verificación falla mientras quede algo', async () => {
    const table = fakeTable(legacyItems);
    const verify = await runPurge(table.client, 't', { mode: 'verify' });
    expect(verify.found).toBe(10);
    expect(exitCodeOf(verify)).toBe(1);
    expect(table.writes()).toEqual([]);
  });

  it('ante un conflicto de versión relee y reintenta sobre el ítem nuevo', async () => {
    let raced = false;
    const table = fakeTable([legacyLink], {
      beforeWrite: (command, items) => {
        if (raced || !(command instanceof PutCommand)) return;
        raced = true;
        // Otro proceso reescribe el enlace (aún legado) entre la lectura y la escritura.
        const [key, current] = [...items.entries()][0]!;
        items.set(key, {
          ...current,
          version: 4,
          data: { trackId: trackId(7), url: 'https://open.spotify.com/track/y', linkedAt: 'L2' },
        });
      },
    });
    const report = await runPurge(table.client, 't', { mode: 'write', now, sleep: noSleep });
    expect(raced).toBe(true);
    expect(report.applied).toBe(1);
    expect(report.conflicts).toEqual([]);
    expect(table.get('LINK', legacyLink.date)).toEqual({
      pk: 'LINK',
      date: legacyLink.date,
      version: 5,
      data: { identification: 'verified', linkedAt: 'L2' },
    });
  });

  it('si el ítem sigue cambiando, lo informa como conflicto sin valores', async () => {
    const table = fakeTable([legacyLink, idClaim], {
      beforeWrite: (command, items) => {
        if (!(command instanceof PutCommand)) return;
        const [key, current] = [...items.entries()].find(([, i]) => i.pk === 'LINK')!;
        items.set(key, { ...current, version: (current.version as number) + 1 });
      },
    });
    const report = await runPurge(table.client, 't', { mode: 'write', now, maxAttempts: 3 });
    expect(report.conflicts).toEqual([{ pk: 'LINK', date: legacyLink.date }]);
    expect(report.applied).toBe(1); // la reserva sí se borró
    expect(exitCodeOf(report)).toBe(2);
    expect(table.writes().filter((name) => name === 'PutCommand')).toHaveLength(3);
  });

  it('reintenta con pausa ante limitación transitoria', async () => {
    let throttled = 0;
    const sleep = vi.fn(noSleep);
    const table = fakeTable([legacyTrack], {
      beforeWrite: () => {
        if (throttled++ < 2) throw new ThrottlingException({ message: 'slow down', $metadata: {} });
      },
    });
    const report = await runPurge(table.client, 't', { mode: 'write', now, sleep });
    expect(report.applied).toBe(1);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(findSpotifyData(table.get('TRACK', legacyTrack.date))).toEqual([]);
  });

  it('el borrado concurrente de una reserva no es un error', async () => {
    const table = fakeTable([idClaim], {
      beforeWrite: (_command, items) => items.clear(),
    });
    const report = await runPurge(table.client, 't', { mode: 'write', now });
    expect(report.applied).toBe(0);
    expect(report.conflicts).toEqual([]);
    expect(exitCodeOf(report)).toBe(0);
  });

  it('una partición sin transformación conocida queda para revisión manual', async () => {
    const table = fakeTable([entryWithUrl, legacyTrack]);
    const report = await runPurge(table.client, 't', { mode: 'write', now });
    expect(report.manual).toEqual([{ pk: 'ENTRY', date: entryWithUrl.date }]);
    expect(report.partitions.ENTRY).toEqual({
      items: 1,
      fix: 0,
      delete: 0,
      manual: 1,
      paths: { 'data.rationale': 1 },
    });
    expect(table.get('ENTRY', entryWithUrl.date)).toEqual(entryWithUrl);
    expect(exitCodeOf(report)).toBe(2);
    const verify = await runPurge(table.client, 't', { mode: 'verify' });
    expect(exitCodeOf(verify)).toBe(1);
  });

  it('un error permanente detiene la corrida sin citar el ítem', async () => {
    const table = fakeTable([legacyTrack], {
      beforeWrite: () => {
        throw Object.assign(new Error(`validation ${trackId(1)}`), { name: 'ValidationException' });
      },
    });
    const run = runPurge(table.client, 't', { mode: 'write', now });
    await expect(run).rejects.toThrow('Write failed on TRACK: ValidationException');
  });
});

describe('planItem y safeKey', () => {
  it('las claves con IDs de Spotify se enmascaran', () => {
    expect(safeKey(idClaim)).toEqual({ pk: 'CLAIM', date: 'id#<redacted>' });
    expect(safeKey({ pk: 'X', date: `https://open.spotify.com/track/${trackId(1)}` })).toEqual({
      pk: 'X',
      date: '<redacted>',
    });
    expect(safeKey(cleanTrack)).toEqual({ pk: 'TRACK', date: cleanTrack.date });
  });

  it('un ítem limpio no tiene plan', () => {
    for (const item of untouched)
      expect(planItem(item, NOW.toISOString())).toEqual({ kind: 'clean' });
  });
});

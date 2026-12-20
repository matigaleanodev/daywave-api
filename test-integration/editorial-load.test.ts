import { describe, expect, it } from 'vitest';
import type { ImportRow, LinkFile } from '../src/catalog/import.ts';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import {
  loadSchedule,
  parseSchedule,
  parseXNotes,
  rollbackSchedule,
  type LoadInput,
} from '../src/editorial/load.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';
import { DynamoTrackRepository } from '../src/tracks/dynamo-repository.ts';
import { LegacyWriteBlockedError } from '../src/tracks/legacy-guard.ts';
import {
  artist,
  BEFORE_LAUNCH,
  catalogSnapshot,
  editorial,
  NOTES,
  work,
} from '../test/support/editorial.ts';
import { snapshotTable } from './support/aws.ts';
import { expectNoSpotify } from '../test/support/spotify-free.ts';
import { track, useTables } from './support/fixtures.ts';

const newTable = useTables();
const day = (n: number) => `2027-01-${String(n).padStart(2, '0')}`;

/** Catálogo sintético de la "sesión 05": cinco obras, cuatro fechas y una reserva. */
function fixture() {
  const works = [1, 2, 3, 4, 5].map((n) => ({ ...work(n), version: 2 }));
  const source = catalogSnapshot(
    works,
    works.map((w) => ({ ...artist(w.artistIds[0]!), version: 2 })),
  );
  source.xrefs = { 'isrc#SYNTH00001': 'wrk_1' };
  const json = {
    period: { from: day(1), to: day(4) },
    editions: [1, 2, 3, 4].map((n) => ({
      date: day(n),
      title: `Tema ${n}`,
      artist: `Artista art_${n}`,
      dateLink: n === 2 ? 'exacta' : 'libre',
      pinned: n === 1,
      reason: { es: 'Motivo editorial de prueba.', en: 'Editorial test reason.' },
      notes: NOTES,
    })),
    reserve: [{ title: 'Tema 5', artist: 'Artista art_5' }],
  };
  const rows: ImportRow[] = [1, 2, 3, 4, 5].map((n) => ({
    key: n === 5 ? 'reserva-1' : day(n),
    title: `Tema ${n}`,
    artist: `Artista art_${n}`,
    workId: `wrk_${n}`,
    recordingId: `rec_${n}`,
    outcome: 'created',
    failures: [],
  }));
  const links: LinkFile = Object.fromEntries(
    [1, 2, 3, 4, 5].map((n) => [
      `rec_${n}`,
      {
        recordingId: `rec_${n}`,
        verdict: 'verified' as const,
        reasons: [],
        checkedAt: '2026-12-01T00:00:00.000Z',
      },
    ]),
  );
  const input = (run = 'enero-2027'): LoadInput => ({
    run,
    schedule: parseSchedule(json),
    rows,
    links,
    source,
  });
  return { input };
}

async function table() {
  const { client, tableName } = await newTable();
  const store = new DynamoEditorialStore(client, tableName);
  const catalog = new DynamoCatalogRepository(client, tableName);
  const target = { store, catalog, now: () => BEFORE_LAUNCH };
  return { client, tableName, store, catalog, target, ...editorial(store, catalog) };
}

describe('carga inicial sobre DynamoDB Local', () => {
  it('copia el catálogo, carga, no publica antes de tiempo y la reversión deja la tabla como estaba', async () => {
    const t = await table();
    const { input } = fixture();
    // Registros previos ajenos a la carga: deben sobrevivir intactos.
    await new DynamoTrackRepository(t.client, t.tableName).create(track('2029-01-01', 90));
    const untouched = await snapshotTable(t.client, t.tableName);

    const dry = await loadSchedule(t.target, input(), { write: false });
    expect(dry.complete).toBe(true);
    expect(await snapshotTable(t.client, t.tableName)).toEqual(untouched);

    const report = await loadSchedule(t.target, input(), { write: true });
    expect(report.catalog).toMatchObject({ copied: 5, identical: 0, artists: 5, xrefs: 1 });
    expect(report.complete).toBe(true);
    expect((await t.catalog.getWork('wrk_1'))?.version).toBe(2);
    const before = new Date('2026-12-31T09:59:59Z');
    const zone = { timezone: 'Pacific/Kiritimati' };
    for (const n of [1, 2, 3, 4]) {
      expect((await t.publicGet(`/api/tracks/${day(n)}`, before, zone)).status).toBe(404);
    }
    expect(
      (await t.publicGet(`/api/tracks/${day(1)}`, new Date('2026-12-31T10:00:00Z'), zone)).status,
    ).toBe(200);

    const again = await loadSchedule(t.target, input(), { write: true });
    expect(again.catalog).toMatchObject({ copied: 0, identical: 5 });
    expect(again.dates.every((d) => d.replayed)).toBe(true);

    const loaded = await snapshotTable(t.client, t.tableName);
    // Cero persistencia: la carga registra la identificación propia, sin datos de Spotify.
    expectNoSpotify(loaded);
    const dryRollback = await rollbackSchedule(t.target, input(), {
      write: false,
      reason: 'ensayo',
    });
    expect(dryRollback.dates.every((d) => d.status === 'reverted')).toBe(true);
    expect(await snapshotTable(t.client, t.tableName)).toEqual(loaded);

    const rollback = await rollbackSchedule(t.target, input(), { write: true, reason: 'ensayo' });
    expect([...rollback.dates, ...rollback.reserves].map((i) => i.status)).toEqual([
      'reverted',
      'reverted',
      'reverted',
      'reverted',
      'reverted',
    ]);
    const after = await snapshotTable(t.client, t.tableName);
    // Las canciones y reservas de la vía antigua siguen como estaban.
    const legacyOnly = (items: Record<string, unknown>[]) =>
      items.filter(
        (i) =>
          ['TRACK', 'CLAIM', 'ARTIST'].includes(String(i.pk)) &&
          !/^(work|art)#/.test(String(i.date)),
      );
    expect(legacyOnly(after)).toEqual(legacyOnly(untouched));
    expect(
      after.filter((i) => i.pk === 'DAY').every((i) => !(i.data as { entryId?: string }).entryId),
    ).toBe(true);
    expect(after.filter((i) => String(i.date).startsWith('work#'))).toEqual([]);
  });

  it('carga notas de X sin aprobarlas, repite sin cambios, conserva ediciones y revierte', async () => {
    const t = await table();
    const { input } = fixture();
    const text = (n: number) => `Song ${n} picked for the test, with a note written only for X.`;
    const xNotes = parseXNotes({
      notes: Object.fromEntries([1, 2, 3, 4].map((n) => [day(n), { text: text(n) }])),
    });
    const report = await loadSchedule(t.target, { ...input(), xNotes }, { write: true });
    expect(report.dates.map((d) => d.xNote?.status)).toEqual(['set', 'set', 'set', 'set']);
    const next = await t.service.xNext({ from: day(1), count: 4 });
    expect(next.summary).toMatchObject({ pending: 4, approved: 0, ready: 0 });
    await t.service.setXNote(day(3), { text: `${text(3)} Edited.` });
    const loaded = await snapshotTable(t.client, t.tableName);
    const again = await loadSchedule(t.target, { ...input(), xNotes }, { write: true });
    expect(again.dates.map((d) => d.xNote?.status)).toEqual([
      'unchanged',
      'unchanged',
      'kept',
      'unchanged',
    ]);
    expect(await snapshotTable(t.client, t.tableName)).toEqual(loaded);
    const rollback = await rollbackSchedule(t.target, input(), { write: true, reason: 'ensayo' });
    expect(rollback.dates.map((d) => d.status)).toEqual([
      'reverted',
      'reverted',
      'reverted',
      'reverted',
    ]);
  });

  it('dos cargas simultáneas no duplican nada y una repetición completa lo que quedó', async () => {
    const t = await table();
    const { input } = fixture();
    const results = await Promise.all([
      loadSchedule(t.target, input(), { write: true }),
      loadSchedule(t.target, input(), { write: true }),
    ]);
    // Dos cargas a la vez solo chocan por conflictos transitorios, nunca por «sin adoptar».
    for (const item of results.flatMap((r) => [...r.dates, ...r.reserves])) {
      if (item.error) expect(item.error.code).toBe('VERSION_CONFLICT');
    }
    const final = await loadSchedule(t.target, input(), { write: true });
    expect(final.complete).toBe(true);
    const entries = await t.service.entries();
    expect(entries).toHaveLength(5);
    expect(new Set(entries.map((e) => e.entry.workId)).size).toBe(5);
    const days = await t.service.calendar(day(1), day(4));
    expect(days.map((d) => [d.date, d.approvals, d.projected])).toEqual(
      [1, 2, 3, 4].map((n) => [day(n), 'approved', true]),
    );
  });

  it('una carga interrumpida con una asignación ajena en el medio se reanuda y se revierte sin tocarla', async () => {
    const t = await table();
    const { input } = fixture();
    await t.catalog.commit({ works: [work(6)] });
    const foreign = await t.approved(6);
    const list = t.store.list.bind(t.store);
    const transact = t.store.transact.bind(t.store);
    let raced = false;
    let cut = true;
    const store = {
      get: t.store.get.bind(t.store),
      list: async (pk: string, range?: { from: string; to: string }) => {
        const items = await list(pk, range);
        if (pk === 'DAY' && range && !raced) {
          raced = true;
          await t.service.assign('2027-03-10', foreign);
        }
        return items;
      },
      transact: async (writes: Parameters<typeof transact>[0]) => {
        const key = (w: (typeof writes)[number]) => (w.type === 'put' ? w.item : w.key);
        if (cut && writes.some((w) => key(w).pk === 'DAY' && key(w).date === day(3))) {
          cut = false;
          throw new Error('corte de red');
        }
        return transact(writes);
      },
    };
    const first = await loadSchedule({ ...t.target, store }, input(), { write: true });
    expect(first.complete).toBe(false);
    expect(first.dates.map((d) => d.error?.code ?? d.status)).toEqual([
      'ready',
      'ready',
      'INTERNAL',
      'ready',
    ]);
    const resumed = await loadSchedule(t.target, input(), { write: true });
    expect(resumed.complete).toBe(true);
    expect((await t.service.entries()).filter((e) => e.entry.workId !== 'wrk_6')).toHaveLength(5);

    const rollback = await rollbackSchedule(t.target, input(), { write: true, reason: 'ensayo' });
    expect(rollback.dates.every((d) => d.status === 'reverted')).toBe(true);
    const [kept] = await t.service.calendar('2027-03-10', '2027-03-10');
    expect(kept).toMatchObject({ entryId: foreign, projected: true });
    const history = await t.service.history();
    expect(history.filter((e) => e.action === 'assigned' && e.date === '2027-03-10')).toHaveLength(
      1,
    );
    expect(history.filter((e) => e.action === 'assigned' && e.date === day(3))).toHaveLength(1);
  });

  it('el dry-run no activa el modelo editorial; la carga sí, y bloquea las altas antiguas', async () => {
    const t = await table();
    const { input } = fixture();
    const legacy = new DynamoTrackRepository(t.client, t.tableName);
    const dry = await loadSchedule(t.target, input(), { write: false });
    expect(dry.notes.join(' ')).toMatch(/activará el modelo editorial/);
    expect(await t.store.get('CONFIG', 'editorial-model')).toBeNull();
    expect(await legacy.create(track('2029-02-01', 91))).toBe('created');

    await loadSchedule(t.target, input(), { write: true });
    await expect(legacy.create(track('2029-03-01', 92))).rejects.toThrow(LegacyWriteBlockedError);
    await rollbackSchedule(t.target, input(), { write: true, reason: 'ensayo' });
    await expect(legacy.create(track('2029-04-01', 93))).rejects.toThrow(LegacyWriteBlockedError);
  });

  it('una canción cargada por la vía antigua en enero frena la carga editorial sin escribir fechas', async () => {
    const t = await table();
    const { input } = fixture();
    await new DynamoTrackRepository(t.client, t.tableName).create(track(day(10), 94));
    const report = await loadSchedule(t.target, input(), { write: true });
    expect(report.complete).toBe(false);
    expect(report.dates.every((d) => d.status === 'blocked')).toBe(true);
    expect(report.dates[0]!.error?.message).toMatch(/sin adoptar/);
    expect((await t.service.calendar(day(1), day(4))).filter((d) => d.entryId)).toEqual([]);
  });

  it('se detiene antes de cargar si el catálogo del destino tiene otra versión de una obra', async () => {
    const t = await table();
    const { input } = fixture();
    await t.catalog.commit({ works: [{ ...work(1), title: { ...work(1).title, value: 'Otro' } }] });
    const untouched = await snapshotTable(t.client, t.tableName);
    await expect(loadSchedule(t.target, input(), { write: true })).rejects.toThrow(/wrk_1 difiere/);
    expect(await snapshotTable(t.client, t.tableName)).toEqual(untouched);
  });
});

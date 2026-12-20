import { describe, expect, it, vi } from 'vitest';
import { generateDailyTrack } from '../src/tracks/generate-daily-track.ts';
import { DynamoPlaylistState } from '../src/playlist/dynamo-state.ts';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import type { CatalogRepository } from '../src/catalog/repository.ts';
import { createCatalogService } from '../src/catalog/service.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';
import { DynamoTrackRepository } from '../src/tracks/dynamo-repository.ts';
import { editTrackDescription } from '../src/tracks/edit-description.ts';
import { LegacyWriteBlockedError } from '../src/tracks/legacy-guard.ts';
import {
  auditControlRecords,
  reindexControlRecords,
  removeTrack,
} from '../src/tracks/maintenance.ts';
import type { IsoDate } from '../src/shared/dates.ts';
import { editorial, NOTES, VERIFIED, work, type WorkSpec } from '../test/support/editorial.ts';
import { expectNoSpotify } from '../test/support/spotify-free.ts';
import { snapshotTable } from './support/aws.ts';
import { track, useTables } from './support/fixtures.ts';

const newTable = useTables();

/** Tabla real (Local) con las obras sintéticas guardadas por el repositorio del catálogo. */
async function world(specs: WorkSpec[] = [{}, {}]) {
  const { client, tableName } = await newTable();
  const catalog = new DynamoCatalogRepository(client, tableName);
  for (const [index, spec] of specs.entries()) {
    const value = work(index + 1, spec);
    await catalog.commit({ works: [value] });
  }
  const store = new DynamoEditorialStore(client, tableName);
  return {
    ...editorial(store, catalog as CatalogRepository),
    client,
    tableName,
    store,
    catalog,
  };
}

const outcomes = async (promises: Promise<unknown>[]) =>
  (await Promise.allSettled(promises)).map((r) => r.status).sort();
const ONE_WINS = ['fulfilled', 'rejected'];

describe('modelo editorial sobre DynamoDB Local', () => {
  it('aprueba, asigna, mueve, sustituye y pospone con sus reclamos', async () => {
    const w = await world();
    const [a, b] = [await w.approved(1), await w.approved(2)];
    await w.service.assign('2027-02-01', a);
    await w.service.assign('2027-03-01', a);
    await w.service.assign('2027-03-01', b, { replace: true });
    expect((await w.store.list('CLAIM')).map((c) => c.date)).toEqual(['work#2027#wrk_2']);
    expect((await w.projected()).map((t) => [t.date, t.title])).toEqual([['2027-03-01', 'Tema 2']]);
    await w.service.postpone('2027-03-01');
    expect(await w.projected()).toEqual([]);
    expect(await w.store.list('CLAIM')).toEqual([]);
    expect((await w.service.history()).length).toBeGreaterThan(6);
  });

  it('dos ediciones para una fecha a la vez: gana una y queda un solo reclamo', async () => {
    const w = await world();
    const [a, b] = [await w.approved(1), await w.approved(2)];
    expect(
      await outcomes([w.service.assign('2027-02-01', a), w.service.assign('2027-02-01', b)]),
    ).toEqual(ONE_WINS);
    expect(await w.store.list('CLAIM')).toHaveLength(1);
    expect(await w.projected()).toHaveLength(1);
  });

  it('la misma obra para dos fechas a la vez: gana una', async () => {
    const w = await world([{}]);
    const a = await w.approved(1);
    const { data } = await w.service.propose({
      workId: 'wrk_1',
      recordingId: 'rec_1b',
      notes: NOTES,
    });
    await w.service.approve(data.id);
    await w.service.link('rec_1b', VERIFIED);
    expect(
      await outcomes([w.service.assign('2027-02-01', a), w.service.assign('2027-09-01', data.id)]),
    ).toEqual(ONE_WINS);
    expect(await w.projected()).toHaveLength(1);
  });

  it('el mismo artista dentro de la ventana a la vez: gana una', async () => {
    const w = await world([{ artistId: 'art_x' }, { artistId: 'art_x' }]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    expect(
      await outcomes([w.service.assign('2027-02-01', a), w.service.assign('2027-02-05', b)]),
    ).toEqual(ONE_WINS);
  });

  it('veto y asignación a la vez no dejan publicada una obra vetada', async () => {
    const w = await world([{}]);
    const a = await w.approved(1);
    await Promise.allSettled([
      w.service.assign('2027-02-01', a),
      w.service.setVeto('work', 'wrk_1', true, { reason: 'no va' }),
    ]);
    expect(await w.projected()).toEqual([]);
  });

  it('fusión y referencia a la vez no dejan una referencia a una obra retirada', async () => {
    const w = await world();
    await outcomes([
      w.service.propose({ workId: 'wrk_1' }),
      createCatalogService(w.catalog).merge('wrk_1', 'wrk_2', 'iguales'),
    ]);
    const entries = await w.store.list('ENTRY');
    const source = await w.catalog.getWork('wrk_1');
    expect(source?.mergedInto !== undefined && entries.length > 0).toBe(false);
  });

  it('la misma orden repetida, incluso a la vez, se aplica una sola vez', async () => {
    const w = await world([{}]);
    const order = { requestId: 'orden-1' };
    await Promise.all([
      w.service.propose({ workId: 'wrk_1' }, order),
      w.service.propose({ workId: 'wrk_1' }, order),
    ]);
    expect((await w.service.propose({ workId: 'wrk_1' }, order)).replayed).toBe(true);
    expect(await w.store.list('ENTRY')).toHaveLength(1);
    expect(await w.service.history()).toHaveLength(1);
  });

  it('una condición incumplida no deja escrituras parciales', async () => {
    const w = await world([{}]);
    const before = await snapshotTable(w.client, w.tableName);
    await expect(
      w.store.transact([
        { type: 'put', item: { pk: 'DAY', date: '2027-02-01' }, expect: 'absent' },
        { type: 'check', key: { pk: 'DAY', date: 'no-existe' }, expect: 1 },
      ]),
    ).rejects.toMatchObject({ name: 'EditorialConflictError' });
    expect(await snapshotTable(w.client, w.tableName)).toEqual(before);
  });

  it('enlace y asignación a la vez terminan coherentes', async () => {
    const w = await world([{}]);
    const id = await w.approved(1);
    await Promise.allSettled([
      w.service.link('rec_1', { identification: 'accepted', tolerate: ['other-version'] }),
      w.service.assign('2027-02-01', id),
    ]);
    const link = await w.store.get('LINK', 'spotify#rec_1');
    expect(link?.data).toMatchObject({ identification: 'accepted' });
    expect(await w.projected()).toHaveLength(1);
    expectNoSpotify([link, await w.projected()]);
  });

  it('el generador antiguo se detiene antes de cualquier llamada externa', async () => {
    const w = await world([{}]);
    await w.service.assign('2027-02-01', await w.approved(1));
    const never = () => Promise.reject(new Error('no debía llamarse'));
    const select = vi.fn(never);
    const getTrack = vi.fn(never);
    await expect(
      generateDailyTrack(
        {
          repository: new DynamoTrackRepository(w.client, w.tableName),
          selector: { select },
          spotify: { getTrack } as never,
          now: () => new Date(),
        },
        '2027-05-01' as IsoDate,
      ),
    ).rejects.toThrow(LegacyWriteBlockedError);
    expect(select).not.toHaveBeenCalled();
    expect(getTrack).not.toHaveBeenCalled();
  });

  it('un alta antigua entre el listado y la primera asignación la frena', async () => {
    const w = await world([{}]);
    const id = await w.approved(1);
    const list = w.store.list.bind(w.store);
    let raced = false;
    w.store.list = async (pk, range) => {
      const items = await list(pk, range);
      if (pk === 'TRACK' && !raced) {
        raced = true;
        const legacy = new DynamoTrackRepository(w.client, w.tableName);
        expect(await legacy.create(track('2027-02-03', 90))).toBe('created');
      }
      return items;
    };
    await expect(w.service.assign('2027-02-01', id)).rejects.toThrow(/sin adoptar/);
    expect(await w.store.get('CONFIG', 'editorial-model')).toBeNull();
    expect((await w.store.list('CLAIM')).filter((c) => c.date.startsWith('work#'))).toEqual([]);
  });

  describe('listados cruzados con otra asignación (falso «sin adoptar»)', () => {
    /** Entre la lectura de días y la de proyecciones de una orden, otra orden termina. */
    function raceAfterDayList(
      w: Awaited<ReturnType<typeof world>>,
      concurrent: () => Promise<unknown>,
    ) {
      const list = w.store.list.bind(w.store);
      let raced = false;
      w.store.list = async (pk, range) => {
        const items = await list(pk, range);
        if (pk === 'DAY' && range && !raced) {
          raced = true;
          await concurrent();
        }
        return items;
      };
    }
    const assigned = async (w: Awaited<ReturnType<typeof world>>) =>
      (await w.service.history())
        .filter((e) => e.action === 'assigned')
        .map((e) => e.date)
        .sort();

    it('la primera activación con otra asignación en el medio termina las dos', async () => {
      const w = await world([{}, {}]);
      const [a, b] = [await w.approved(1), await w.approved(2)];
      raceAfterDayList(w, () => w.service.assign('2027-02-10', b));
      await w.service.assign('2027-02-01', a);
      expect((await w.projected()).map((t) => t.date)).toEqual(['2027-02-01', '2027-02-10']);
      expect(await w.store.get('CONFIG', 'editorial-model')).not.toBeNull();
      expect(await assigned(w)).toEqual(['2027-02-01', '2027-02-10']);
    });

    it('la misma fecha tomada en el medio se informa como ocupada', async () => {
      const w = await world([{}, {}]);
      const [a, b] = [await w.approved(1), await w.approved(2)];
      raceAfterDayList(w, () => w.service.assign('2027-02-01', b));
      await expect(w.service.assign('2027-02-01', a)).rejects.toMatchObject({
        code: 'DATE_TAKEN',
      });
      expect(await w.store.list('CLAIM')).toHaveLength(1);
    });

    it('asignaciones paralelas en fechas distintas: ninguna queda frenada por «sin adoptar»', async () => {
      const w = await world([{}, {}, {}, {}]);
      const ids = [
        await w.approved(1),
        await w.approved(2),
        await w.approved(3),
        await w.approved(4),
      ];
      const order = (n: number) => ({ requestId: `paralela-${n}` });
      const run = () =>
        Promise.allSettled(
          ids.map((id, n) => w.service.assign(`2027-0${n + 2}-01`, id, {}, order(n))),
        );
      for (const result of await run()) {
        // Solo vale un conflicto transitorio que agotó sus reintentos; nunca una regla.
        if (result.status === 'rejected') {
          expect(result.reason).toMatchObject({ code: 'VERSION_CONFLICT' });
        }
      }
      expect((await run()).every((r) => r.status === 'fulfilled')).toBe(true);
      expect(await assigned(w)).toEqual(['2027-02-01', '2027-03-01', '2027-04-01', '2027-05-01']);
      expect(await w.store.list('CLAIM')).toHaveLength(4);
      expect(await w.projected()).toHaveLength(4);
    });

    it('una canción antigua real sigue bloqueando aunque se cruce otra asignación', async () => {
      const w = await world([{}, {}]);
      const legacy = new DynamoTrackRepository(w.client, w.tableName);
      expect(await legacy.create(track('2026-12-20', 90))).toBe('created');
      const [a, b] = [await w.approved(1), await w.approved(2)];
      raceAfterDayList(w, () => w.service.assign('2027-03-10', b));
      const error = (await w.service.assign('2027-01-05', a).catch((e: unknown) => e)) as Error;
      expect(error).toMatchObject({ code: 'RULE_VIOLATION' });
      expect(error.message).toContain('sin adoptar: 2026-12-20');
      expect(error.message).not.toContain('2027-03-10');
    });
  });

  it('con el modelo activo, todas las operaciones editoriales siguen funcionando', async () => {
    const w = await world([{}, {}, {}]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    await w.service.assign('2027-02-01', a);
    const c = await w.approved(3);
    await w.service.assign('2027-03-01', c);
    await w.service.revise(a, { notes: { es: `${NOTES.es} Fe.` }, approve: true });
    await w.service.setPinned('2027-02-01', true);
    await w.service.setPinned('2027-02-01', false);
    await w.service.assign('2027-02-01', b, { replace: true });
    await w.service.assign('2027-04-01', b);
    await w.service.link('rec_2', VERIFIED);
    await w.service.setVeto('work', 'wrk_3', true, { reason: 'no va' });
    await w.service.setVeto('work', 'wrk_3', false, { reason: 'revisado' });
    await w.service.revalidate();
    await w.service.postpone('2027-03-01');
    await w.service.reject(c, { reason: 'no encaja' });
    expect((await w.projected()).map((t) => t.date)).toEqual(['2027-04-01']);
    expect(
      await new DynamoPlaylistState(w.client, w.tableName).savePlaylist({
        year: 2027,
        playlistId: 'synthetic',
        url: 'https://example.invalid/playlist',
        createdAt: '2027-01-02T00:00:00.000Z',
      }),
    ).toBe('created');
  });

  it('las escrituras antiguas quedan bloqueadas y la auditoría ignora lo editorial', async () => {
    const w = await world([{}]);
    const legacy = new DynamoTrackRepository(w.client, w.tableName);
    expect(await legacy.create(track('2029-01-01', 90))).toBe('created');
    await w.service.assign('2027-02-01', await w.approved(1));
    const before = await snapshotTable(w.client, w.tableName);
    await expect(legacy.create(track('2027-05-01', 91))).rejects.toThrow(LegacyWriteBlockedError);
    await expect(
      editTrackDescription(w.client, w.tableName, {
        date: '2027-02-01' as IsoDate,
        newDescription: 'Otra descripción suficientemente larga para pasar la validación.',
      }),
    ).rejects.toThrow(LegacyWriteBlockedError);
    await expect(reindexControlRecords(w.client, w.tableName, { write: true })).rejects.toThrow(
      LegacyWriteBlockedError,
    );
    await expect(removeTrack(w.client, w.tableName, '2029-01-01' as IsoDate)).rejects.toThrow(
      LegacyWriteBlockedError,
    );
    expect(await snapshotTable(w.client, w.tableName)).toEqual(before);
    const audit = await auditControlRecords(w.client, w.tableName);
    expect(audit.findings.filter((f) => JSON.stringify(f).includes('wrk_'))).toEqual([]);
  });

  it('nota de X: escribe, aprueba, consulta fechas futuras y no cambia lo público', async () => {
    const w = await world([{}, {}]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    await w.service.assign('2027-02-01', a);
    await w.service.assign('2027-02-02', b);
    const before = await snapshotTable(w.client, w.tableName);
    const projected = await w.projected();
    const text = 'A song picked for this test, with a short note written only for X.';
    await w.service.setXNote('2027-02-01', { text });
    await w.service.setXNote(a, { approve: true, expectedXRevision: 1 });
    await expect(
      w.service.setXNote(a, { text: `${text} Again.`, expectedXRevision: 0 }),
    ).rejects.toThrow(/versión 1/);
    expect(await w.projected()).toEqual(projected);
    const next = await w.service.xNext({ from: '2027-02-01', count: 3 });
    expect(next.posts.map((p) => [p.date, p.status, p.ready])).toEqual([
      ['2027-02-01', 'approved', true],
      ['2027-02-02', 'incomplete', false],
      ['2027-02-03', 'incomplete', false],
    ]);
    // Solo cambió la entrada y su historial: ni días, ni reclamos, ni proyección.
    const after = await snapshotTable(w.client, w.tableName);
    const changed = (after as { pk: string; date: string }[]).filter(
      (item) => !(before as unknown[]).some((old) => JSON.stringify(old) === JSON.stringify(item)),
    );
    expect([...new Set(changed.map((i) => i.pk.replace(/#\d+$/, '')))].sort()).toEqual([
      'ENTRY',
      'EVENT',
      'REQ',
    ]);
  });

  it('nota de X: dos escrituras a la vez sobre la misma versión, gana una', async () => {
    const w = await world([{}]);
    const a = await w.approved(1);
    expect(
      await outcomes([
        w.service.setXNote(a, {
          text: 'First note written for X, long enough to pass.',
          expectedXRevision: 0,
        }),
        w.service.setXNote(a, {
          text: 'Second note written for X, long enough to pass.',
          expectedXRevision: 0,
        }),
      ]),
    ).toEqual(ONE_WINS);
    expect((await w.service.show(a)).entry.xNote?.revision).toBe(1);
  });
});

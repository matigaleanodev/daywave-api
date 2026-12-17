/**
 * Curador en sombra sobre DynamoDB Local, con las etapas reales y el modelo simulado: la frontera
 * de `SHADOW#` con condiciones reales, una corrida `--write` que deja intactos la programación y el
 * catálogo, el dry-run que no escribe y dos corridas iguales a la vez que no duplican nada.
 */
import { describe, expect, it } from 'vitest';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import type { CatalogRepository } from '../src/catalog/repository.ts';
import type { Work } from '../src/catalog/types.ts';
import { draftGuide } from '../src/curator/guide.ts';
import { ScriptedCuratorModel, type ModelCall } from '../src/curator/model.ts';
import { createNoteStage } from '../src/curator/notes/stage.ts';
import { runShadow, type ShadowDependencies } from '../src/curator/run.ts';
import { createSelector } from '../src/curator/selection/stage.ts';
import { ShadowBoundaryError, ShadowWriter } from '../src/curator/shadow-store.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';
import { createEphemerisRepository } from '../src/ephemeris/repository.ts';
import { editorial, work } from '../test/support/editorial.ts';
import { clean, draft } from '../test/curator/notes/support.ts';
import { NOW, pick, snapshotWithXrefs } from '../test/curator/selection/support.ts';
import { snapshotTable } from './support/aws.ts';
import { useTables } from './support/fixtures.ts';

const newTable = useTables();
const FROM = '2027-02-10';
const TO = '2027-02-12';
const GUIDE = draftGuide('# Guía\n\nUna canción por día, elegida por lo que dice la música.');

const sourced = <T>(value: T, source: 'listenbrainz' | 'wikidata' = 'listenbrainz') => ({
  value,
  source,
  retrievedAt: '2026-12-01T00:00:00.000Z',
  confidence: 'high' as const,
});
const recognized = (w: Work): Work => ({
  ...w,
  recognition: { artistRank: sourced(4), wikidataItem: sourced('Q1', 'wikidata') },
});

async function world() {
  const { client, tableName } = await newTable();
  const catalog = new DynamoCatalogRepository(client, tableName);
  const snapshot = snapshotWithXrefs(
    [1, 2, 3, 4, 5].map((n) => recognized(work(n, n < 3 ? { artistId: 'art_x' } : {}))),
  );
  await catalog.commit({
    works: snapshot.works,
    artists: snapshot.artists,
    xrefs: Object.entries(snapshot.xrefs).map(([key, target]) => ({ key, target })),
    copy: true,
  });
  const store = new DynamoEditorialStore(client, tableName);
  const w = editorial(store, catalog as CatalogRepository);
  await w.service.assign('2027-02-01', await w.approved(3));
  await w.service.setVeto('work', 'wrk_5', true, { reason: 'prueba' });

  const model = () =>
    new ScriptedCuratorModel({
      select: [
        (call: ModelCall) => {
          const dates = (call.input as { dates: string[] }).dates;
          return {
            dates: [
              { date: dates[0], picks: [pick(1, { artist: 'Artista art_x' }), pick(3)] },
              { date: dates[1], picks: [pick(2, { artist: 'Artista art_x' }), pick(4)] },
              { date: dates[2], picks: [pick(5)] },
            ],
          };
        },
      ],
      draft: [draft()],
      verify: [clean],
    });
  const deps = (write: boolean): ShadowDependencies => ({
    reader: store,
    ...(write && { writer: new ShadowWriter(store) }),
    catalog,
    ephemerides: createEphemerisRepository(store),
    model: model(),
    selector: createSelector({ now: () => NOW }),
    notes: createNoteStage(),
    now: () => NOW,
  });
  const snapshot_ = () => snapshotTable(client, tableName);
  return { store, deps, snapshot: snapshot_ };
}

const key = (item: Record<string, unknown>) => `${String(item.pk)}|${String(item.date)}`;

describe('curador en sombra sobre DynamoDB Local', () => {
  it('ShadowWriter solo escribe SHADOW# una vez y nunca borra', async () => {
    const { store, snapshot } = await world();
    const writer = new ShadowWriter(store);
    const item = { pk: 'SHADOW#2027-02-10', date: 'prueba', version: 1, data: {} };
    await writer.transact([{ type: 'put', item, expect: 'absent' }]);
    await expect(writer.transact([{ type: 'put', item, expect: 'absent' }])).rejects.toThrow();
    for (const pk of ['DAY', 'SHADOW', 'SHADOWX#2027-02-10', 'shadow#2027-02-10']) {
      await expect(
        writer.transact([{ type: 'put', item: { ...item, pk }, expect: 'absent' }]),
      ).rejects.toBeInstanceOf(ShadowBoundaryError);
    }
    await expect(
      writer.transact([{ type: 'put', item: { ...item, date: 'otra' } }]),
    ).rejects.toBeInstanceOf(ShadowBoundaryError);
    await expect(
      writer.transact([{ type: 'delete', key: { pk: item.pk, date: item.date } }]),
    ).rejects.toBeInstanceOf(ShadowBoundaryError);
    expect((await snapshot()).filter((i) => String(i.pk).startsWith('SHADOW'))).toHaveLength(1);
  });

  it('el dry-run no escribe y la corrida con --write solo agrega SHADOW#', async () => {
    const w = await world();
    const before = await w.snapshot();

    const dry = await runShadow(w.deps(false), {
      from: FROM,
      to: TO,
      runId: 'feb-1',
      guide: GUIDE,
    });
    expect(dry.written).toBe(false);
    expect(await w.snapshot()).toEqual(before);

    const outcome = await runShadow(w.deps(true), {
      from: FROM,
      to: TO,
      runId: 'feb-1',
      guide: GUIDE,
    });
    expect(outcome.proposals.map((p) => [p.date, p.status, p.candidate?.workId])).toEqual([
      [FROM, 'proposed', 'wrk_1'],
      ['2027-02-11', 'proposed', 'wrk_4'],
      [TO, 'rejected-by-rules', 'wrk_5'],
    ]);
    const after = await w.snapshot();
    const previous = new Map(before.map((i) => [key(i), i]));
    const added = after.filter((i) => !previous.has(key(i)));
    expect(added.length).toBe(4);
    expect(added.every((i) => String(i.pk).startsWith('SHADOW#'))).toBe(true);
    // Todo lo que había (programación, entradas, enlaces, catálogo) sigue idéntico.
    for (const item of before) expect(after.find((i) => key(i) === key(item))).toEqual(item);

    const replay = await runShadow(w.deps(true), {
      from: FROM,
      to: TO,
      runId: 'feb-1',
      guide: GUIDE,
    });
    expect(replay.replayed).toBe(true);
    expect(await w.snapshot()).toEqual(after);
  });

  it('dos corridas iguales a la vez no duplican ni pisan lo guardado', async () => {
    const w = await world();
    const request = { from: FROM, to: TO, runId: 'feb-2', guide: GUIDE };
    const results = await Promise.allSettled([
      runShadow(w.deps(true), request),
      runShadow(w.deps(true), request),
    ]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    const items = await w.snapshot();
    expect(items.filter((i) => i.pk === 'SHADOW#RUN')).toHaveLength(1);
    for (const date of [FROM, '2027-02-11', TO]) {
      expect(items.filter((i) => i.pk === `SHADOW#${date}`)).toHaveLength(1);
    }
  });
});

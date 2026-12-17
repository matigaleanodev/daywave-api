/**
 * Evaluación del curador en sombra sobre DynamoDB Local: la revisión de Mati solo agrega
 * `SHADOW#REVIEW`, el informe no escribe nada y la revalidación corre contra la tabla real.
 */
import { describe, expect, it } from 'vitest';
import { DynamoCatalogRepository } from '../src/catalog/dynamo-repository.ts';
import type { CatalogRepository } from '../src/catalog/repository.ts';
import { runCuratorCli } from '../src/curator/cli.ts';
import { recordShadowRun, ShadowWriter } from '../src/curator/shadow-store.ts';
import type { ShadowProposal } from '../src/curator/types.ts';
import { DynamoEditorialStore } from '../src/editorial/dynamo-store.ts';
import { editorial, work } from '../test/support/editorial.ts';
import { proposal, run } from '../test/curator/evaluation/fixtures.ts';
import { snapshotTable } from './support/aws.ts';
import { useTables } from './support/fixtures.ts';

const newTable = useTables();
const NOW = new Date('2027-01-10T12:00:00Z');

const pick = (date: string, n: number): ShadowProposal => {
  const p = proposal(date, 'feb-1', { workId: `wrk_${n}` });
  return { ...p, candidate: { ...p.candidate!, recordingId: `rec_${n}` } };
};

async function world() {
  const { client, tableName } = await newTable();
  const catalog = new DynamoCatalogRepository(client, tableName);
  for (const n of [1, 2, 3]) {
    await catalog.commit({ works: [work(n, n < 3 ? { artistId: 'art_x' } : {})] });
  }
  const store = new DynamoEditorialStore(client, tableName);
  const w = editorial(store, catalog as CatalogRepository);
  // Mati programó la obra 3 en marzo: la propuesta del curador para otra fecha choca con D-1.
  await w.service.assign('2027-03-20', await w.approved(3));
  await recordShadowRun(
    store,
    new ShadowWriter(store),
    run('feb-1', '2027-03-01', '2027-03-10', '2027-01-09T10:00:00Z'),
    [pick('2027-03-01', 1), pick('2027-03-05', 2), pick('2027-03-10', 3)],
  );
  const cli = async (...argv: string[]) => {
    const lines: string[] = [];
    const code = await runCuratorCli([...argv, '--dynamodb-endpoint=local'], {
      env: {},
      log: (line) => lines.push(line),
      now: () => NOW,
      backend: () => Promise.resolve({ store, catalog }),
    });
    return { code, output: lines.join('\n') };
  };
  return { client, tableName, cli };
}

describe('evaluación del curador sobre DynamoDB Local', () => {
  it('la revisión solo agrega SHADOW#REVIEW y el informe no escribe', async () => {
    const w = await world();
    const before = await snapshotTable(w.client, w.tableName);

    const reviewed = await w.cli(
      'review',
      '2027-03-01',
      '--run=feb-1',
      '--decision=approve',
      '--reason=encaja',
      '--write',
    );
    expect(reviewed.code).toBe(0);
    const afterReview = await snapshotTable(w.client, w.tableName);
    const added = afterReview.filter(
      (item) => !before.some((b) => b.pk === item.pk && b.date === item.date),
    );
    expect(added.map((i) => i.pk)).toEqual(['SHADOW#REVIEW']);
    expect(afterReview.length).toBe(before.length + 1);

    const report = await w.cli('report', '--from=2027-03-01', '--to=2027-03-10', '--json');
    expect(report.code).toBe(0);
    expect(await snapshotTable(w.client, w.tableName)).toEqual(afterReview);

    const e = JSON.parse(report.output) as {
      readyForAuthorization: boolean;
      hardRules: { revalidated: number; revalidation: { date: string; blocking: string[] }[] };
    };
    expect(e.readyForAuthorization).toBe(false);
    // D-2 entre las dos propuestas del mismo artista (cada una choca con la otra) y D-1 contra lo
    // que programó Mati.
    expect(e.hardRules.revalidated).toBe(3);
    expect(e.hardRules.revalidation.find((r) => r.date === '2027-03-05')?.blocking).toContain(
      'D-2',
    );
    expect(e.hardRules.revalidation.find((r) => r.date === '2027-03-10')?.blocking).toContain(
      'D-1',
    );
  });

  it('una revisión sobre una corrida inexistente no escribe nada', async () => {
    const w = await world();
    const before = await snapshotTable(w.client, w.tableName);
    const result = await w.cli(
      'review',
      '2027-03-01',
      '--run=otra',
      '--decision=reject',
      '--reason=no',
      '--write',
    );
    expect(result.code).toBe(2);
    expect(await snapshotTable(w.client, w.tableName)).toEqual(before);
  });
});

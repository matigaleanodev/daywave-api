/**
 * La etapa de notas dentro de una corrida completa en sombra: selección simulada que arma la
 * ficha con `buildFactSheet`, notas con el modelo guionado y registro en `SHADOW#`.
 */
import { describe, expect, it } from 'vitest';
import { InMemoryCatalogRepository } from '../../../src/catalog/in-memory-repository.ts';
import { draftGuide } from '../../../src/curator/guide.ts';
import { ScriptedCuratorModel } from '../../../src/curator/model.ts';
import { buildFactSheet } from '../../../src/curator/notes/fact-sheet.ts';
import { createNoteStage } from '../../../src/curator/notes/stage.ts';
import { runShadow, type Selector } from '../../../src/curator/run.ts';
import { ShadowWriter } from '../../../src/curator/shadow-store.ts';
import { InMemoryEditorialStore } from '../../../src/editorial/store.ts';
import { createEphemerisRepository } from '../../../src/ephemeris/repository.ts';
import { artist, work } from '../../support/editorial.ts';
import { candidate, clean, draft, versions } from './support.ts';

const FROM = '2027-02-10';
const TO = '2027-02-11';

function setup(script: ConstructorParameters<typeof ScriptedCuratorModel>[0]) {
  const works = [work(1), work(2)];
  const catalog = new InMemoryCatalogRepository({
    works,
    artists: [artist('art_1'), artist('art_2')],
    xrefs: {},
  });
  const store = new InMemoryEditorialStore();
  const selector: Selector = {
    async select({ date }) {
      const w = date === FROM ? works[0]! : works[1]!;
      const recording = w.recordings[0]!;
      const factSheet = buildFactSheet(
        { work: w, recording, artist: await catalog.getArtist(recording.artistId) },
        date,
      );
      return {
        candidate: candidate({ workId: w.id, recordingId: recording.id, title: w.title.value }),
        factSheet,
        validation: {
          rulesVersion: versions.rules,
          blocking: [],
          review: [],
          warnings: [],
          via: 'test',
        },
        alternatives: [],
        errors: [],
      };
    },
  };
  const model = new ScriptedCuratorModel(script);
  const deps = {
    reader: store,
    writer: new ShadowWriter(store),
    catalog,
    ephemerides: createEphemerisRepository(store),
    model,
    selector,
    notes: createNoteStage(),
    now: () => new Date('2027-01-05T12:00:00Z'),
  };
  return { deps, store, model };
}

describe('notas en una corrida en sombra', () => {
  it('registra notas, verificación y métricas solo en SHADOW#; ninguna queda aprobada', async () => {
    const invented = 'Fue número uno durante meses.';
    const { deps, store } = setup({
      draft: [
        draft(),
        draft({ es: `${draft().es} ${invented}` }),
        draft({ es: `${draft().es} ${invented}` }),
      ],
      verify: [
        clean,
        { unsupported: [{ language: 'es', excerpt: invented, kind: 'fact' }] },
        { unsupported: [{ language: 'es', excerpt: invented, kind: 'fact' }] },
      ],
    });
    const outcome = await runShadow(deps, {
      from: FROM,
      to: TO,
      runId: 'notas-1',
      guide: draftGuide('# Guía\n\nLas notas hablan de la música.'),
    });

    expect(outcome.written).toBe(true);
    expect(outcome.proposals.map((p) => [p.date, p.status, p.verification?.status])).toEqual([
      [FROM, 'proposed', 'verified'],
      [TO, 'needs-review', 'flagged'],
    ]);
    expect(outcome.run.metrics).toMatchObject({
      proposed: 1,
      needsReview: 1,
      redrafts: 1,
      unsupportedClaims: 1,
    });

    const items = await store.list('SHADOW#RUN');
    expect(items).toHaveLength(1);
    for (const date of [FROM, TO]) {
      expect(await store.list(`SHADOW#${date}`)).toHaveLength(1);
      expect(await store.list('DAY')).toHaveLength(0);
    }
    expect(await store.list('ENTRY')).toHaveLength(0);
  });
});

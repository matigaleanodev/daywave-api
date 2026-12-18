/**
 * La etapa de selección dentro de una corrida completa en sombra, con el modelo simulado y las
 * notas del hilo 3: una sola llamada `select`, nada de Spotify en la entrada (S-1, K-2), elección
 * con el motor de reglas, registro solo en `SHADOW#` y nada aprobado ni asignado (A-7, S-4).
 */
import { describe, expect, it, vi } from 'vitest';
import type { Work } from '../../../src/catalog/types.ts';
import { draftGuide } from '../../../src/curator/guide.ts';
import { ScriptedCuratorModel, type ModelCall } from '../../../src/curator/model.ts';
import { createNoteStage } from '../../../src/curator/notes/stage.ts';
import { runShadow, type Selector } from '../../../src/curator/run.ts';
import { createSelector } from '../../../src/curator/selection/stage.ts';
import { ShadowWriter } from '../../../src/curator/shadow-store.ts';
import { assertSpotifyFree } from '../../../src/curator/spotify-guard.ts';
import { createEphemerisRepository } from '../../../src/ephemeris/repository.ts';
import { candidateFor, factSheetFor, passing } from '../../support/curator.ts';
import { spotify, work } from '../../support/editorial.ts';
import { clean, draft } from '../notes/support.ts';
import { NOW, pick, selectionWorld } from './support.ts';

const FROM = '2027-02-10';
const TO = '2027-02-12';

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

function setup() {
  const w = selectionWorld([
    recognized(work(1, { artistId: 'art_x' })),
    recognized(work(2, { artistId: 'art_x' })),
    recognized(work(3)),
    recognized(work(4)),
    recognized(work(5)),
  ]);
  const select = (call: ModelCall) => {
    const dates = (call.input as { dates: string[] }).dates;
    return {
      dates: [
        { date: dates[0], picks: [pick(1, { artist: 'Artista art_x' }), pick(3)] },
        // wrk_2 es del mismo artista que la elección del día anterior: D-2 la frena.
        { date: dates[1], picks: [pick(2, { artist: 'Artista art_x' }), pick(4)] },
        // wrk_5 está vetada y es la única candidata: el curador la frena.
        { date: dates[2], picks: [pick(5)] },
      ],
    };
  };
  const model = new ScriptedCuratorModel({ select: [select], draft: [draft()], verify: [clean] });
  const deps = {
    reader: w.store,
    writer: new ShadowWriter(w.store),
    catalog: w.catalog,
    ephemerides: createEphemerisRepository(w.store),
    model,
    selector: createSelector({ now: () => NOW }),
    notes: createNoteStage(),
    now: () => NOW,
  };
  return { w, deps, model };
}

describe('selección en una corrida en sombra', () => {
  it('elige con las reglas, registra solo en SHADOW# y no aprueba ni asigna nada', async () => {
    const { w, deps, model } = setup();
    // Una edición real con enlace de Spotify: el enlace nunca debe llegar al modelo.
    await w.service.assign('2027-02-01', await w.approved(3));
    await w.service.setVeto('work', 'wrk_5', true, { reason: 'prueba' });
    const before = {
      days: await w.store.list('DAY'),
      entries: await w.store.list('ENTRY'),
      links: await w.store.list('LINK'),
    };
    const transact = vi.spyOn(w.store, 'transact');
    const commit = vi.spyOn(w.catalog, 'commit');

    const outcome = await runShadow(deps, {
      from: FROM,
      to: TO,
      runId: 'seleccion-1',
      guide: draftGuide('# Guía\n\nUna canción por día, elegida por lo que dice la música.'),
    });

    const selects = model.calls.filter((c) => c.purpose === 'select');
    expect(selects).toHaveLength(1);
    const input = JSON.stringify(selects[0]?.input);
    expect(() => assertSpotifyFree(selects[0]?.input)).not.toThrow();
    expect(input).not.toContain(spotify(3));
    expect(input).not.toMatch(/listens|artistRank|popularity/);

    expect(outcome.proposals.map((p) => [p.date, p.status, p.candidate?.workId])).toEqual([
      [FROM, 'proposed', 'wrk_1'],
      ['2027-02-11', 'proposed', 'wrk_4'],
      [TO, 'rejected-by-rules', 'wrk_5'],
    ]);
    const [first, second, third] = outcome.proposals;
    expect(first?.candidate?.rationale).toMatchObject({
      recognition: [
        { kind: 'artist-rank', factRef: 'recognition.artistRank' },
        { kind: 'wikidata', factRef: 'recognition.wikidata' },
      ],
      facts: ['recognition.artistRank', 'recognition.wikidata'],
      uncertainty: [],
    });
    expect(first?.validation?.via).toMatch(/assessCandidate/);
    expect(second?.alternatives).toEqual([
      expect.objectContaining({ title: 'Tema 2', reason: expect.stringMatching(/D-2/) }),
    ]);
    expect(third?.validation?.blocking.map((b) => b.rule)).toContain('D-10');
    expect(third?.notes).toBeUndefined();
    expect(outcome.run.metrics).toMatchObject({
      proposed: 2,
      rejectedByRules: 1,
      hardRuleViolations: 0,
    });

    // Solo SHADOW#: la programación, las entradas y los enlaces siguen iguales.
    const pks = transact.mock.calls.flatMap(([writes]) =>
      writes.map((x) => (x.type === 'put' ? x.item.pk : x.key.pk)),
    );
    expect(pks.length).toBeGreaterThan(0);
    expect(pks.every((pk) => pk.startsWith('SHADOW#'))).toBe(true);
    expect(commit).not.toHaveBeenCalled();
    expect(await w.store.list('DAY')).toEqual(before.days);
    expect(await w.store.list('ENTRY')).toEqual(before.entries);
    expect(await w.store.list('LINK')).toEqual(before.links);
    for (const p of outcome.proposals) expect(p.status).not.toBe('approved');
  });

  it('si el modelo no trae candidatas válidas, cada fecha queda fallida sin inventar nada', async () => {
    const { deps } = setup();
    deps.model = new ScriptedCuratorModel({
      select: [{ dates: [] }],
      draft: [draft()],
      verify: [clean],
    });
    const outcome = await runShadow(deps, {
      from: FROM,
      to: FROM,
      runId: 'seleccion-2',
      guide: draftGuide('# Guía'),
    });
    expect(outcome.proposals).toEqual([
      expect.objectContaining({ status: 'failed', errors: [expect.stringMatching(/selección/)] }),
    ]);
  });

  it('una propuesta retomada de una corrida cortada sigue contando para D-2', async () => {
    const { deps } = setup();
    const inner = createSelector({ now: () => NOW });
    // La primera fecha llega ya resuelta (como al retomar): no pasó por la etapa de selección.
    const resumed: Selector = {
      select: (input, env) =>
        input.date === FROM
          ? Promise.resolve({
              candidate: candidateFor(1, { artist: 'Artista art_x' }),
              factSheet: factSheetFor(1),
              validation: passing(),
              alternatives: [],
              errors: [],
            })
          : inner.select(input, env),
    };
    const outcome = await runShadow(
      { ...deps, selector: resumed },
      { from: FROM, to: '2027-02-11', runId: 'seleccion-3', guide: draftGuide('# Guía') },
    );
    expect(outcome.proposals.map((p) => [p.status, p.candidate?.workId])).toEqual([
      ['proposed', 'wrk_1'],
      ['proposed', 'wrk_4'],
    ]);
    expect(outcome.proposals[1]?.alternatives[0]?.reason).toMatch(/D-2/);
  });
});

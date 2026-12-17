/** Utilidades de las pruebas de notas: candidata, contexto y entorno mínimos, sin red. */
import { InMemoryCatalogRepository } from '../../../src/catalog/in-memory-repository.ts';
import type { CuratorContext } from '../../../src/curator/context.ts';
import {
  guardedModel,
  ScriptedCuratorModel,
  type ScriptedAnswer,
} from '../../../src/curator/model.ts';
import type { StageEnv } from '../../../src/curator/run.ts';
import {
  PROMPT_VERSION,
  type CuratorCandidate,
  type FactSheet,
} from '../../../src/curator/types.ts';
import { InMemoryEditorialStore } from '../../../src/editorial/store.ts';
import { RULES_VERSION } from '../../../src/editorial/types.ts';

export const DATE = '2027-02-10';

export const versions = {
  rules: RULES_VERSION,
  guide: 'v1',
  prompt: PROMPT_VERSION,
  model: 'scripted-model',
};

export function candidate(extra: Partial<CuratorCandidate> = {}): CuratorCandidate {
  return {
    origin: 'model',
    title: 'Tema 1',
    artist: 'Artista art_1',
    workId: 'wrk_1',
    recordingId: 'rec_1',
    exploration: false,
    unfamiliar: false,
    rationale: {
      artistic: 'Una melodía que crece sin apuro.',
      recognition: [{ kind: 'listens', factRef: 'recognition.listens' }],
      facts: [],
      uncertainty: [],
      versions,
    },
    ...extra,
  };
}

export const sheet = (extra: FactSheet['facts'] = []): FactSheet => ({
  workId: 'wrk_1',
  recordingId: 'rec_1',
  facts: [
    { id: 'title', field: 'title', value: 'Tema 1', source: 'musicbrainz', confidence: 'high' },
    {
      id: 'artist',
      field: 'artist',
      value: 'Artista art_1',
      source: 'musicbrainz',
      confidence: 'high',
    },
    { id: 'album', field: 'album', value: 'Disco 1', source: 'musicbrainz', confidence: 'high' },
    { id: 'year', field: 'year', value: 1991, source: 'musicbrainz', confidence: 'medium' },
    ...extra,
  ],
});

export function context(): CuratorContext {
  return {
    targetDates: [DATE],
    guide: { version: 'v1', markdown: '# Guía\n\nLas notas hablan de la música.' },
    rules: { version: RULES_VERSION, summary: [] },
    past: [],
    future: [],
    ephemerides: [],
    vetoes: [],
    precedents: [],
    decisions: [],
    recentNotes: [
      {
        date: '2027-01-02',
        title: 'Otra',
        artist: 'Otro',
        es: 'Una nota anterior aprobada que sirve de referencia de voz.',
        en: 'An earlier approved note used only as a voice reference.',
      },
    ],
  };
}

export function env(script: Partial<Record<'draft' | 'verify' | 'select', ScriptedAnswer[]>>) {
  const scripted = new ScriptedCuratorModel(script);
  const model = guardedModel(scripted);
  const stageEnv: StageEnv = {
    model,
    context: context(),
    versions,
    catalog: new InMemoryCatalogRepository(),
    reader: new InMemoryEditorialStore(),
  };
  return { scripted, model, env: stageEnv };
}

export const ES =
  'Una guitarra limpia abre el tema y la voz entra casi en susurro, con una calma que nunca se vuelve fría.';
export const EN =
  'A clean guitar opens the song and the voice comes in almost whispering, calm without ever turning cold.';

export interface RawClaim {
  language: 'es' | 'en';
  text: string;
  kind: string;
  factRef: string | null;
}

export const appreciation = (language: 'es' | 'en', text: string): RawClaim => ({
  language,
  text,
  kind: 'appreciation',
  factRef: null,
});

export const fact = (language: 'es' | 'en', text: string, factRef: string | null): RawClaim => ({
  language,
  text,
  kind: 'fact',
  factRef,
});

export const draft = (extra: Record<string, unknown> = {}) => ({
  es: ES,
  en: EN,
  confident: true,
  claims: [appreciation('es', ES), appreciation('en', EN)],
  ...extra,
});

export const clean = { unsupported: [] };

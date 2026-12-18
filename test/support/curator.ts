/** Curador en sombra sobre el mundo editorial en memoria. Datos inventados: sin proveedores. */
import type { Work } from '../../src/catalog/types.ts';
import { draftGuide } from '../../src/curator/guide.ts';
import type { NoteStage, Selector, SelectionResult } from '../../src/curator/run.ts';
import type {
  CuratorCandidate,
  DraftNotes,
  FactSheet,
  NoteVerification,
  ValidationOutcome,
} from '../../src/curator/types.ts';
import { RULES_VERSION } from '../../src/editorial/types.ts';
import { verifiedEphemeris, seedEphemeris } from './ephemeris-editorial.ts';
import { work, world } from './editorial.ts';

export const GUIDE_MD = `# Guía editorial de prueba

## Identidad
Una canción por día, reconocible y musicalmente interesante.

## Voz
Las notas hablan de la música, no son entradas de enciclopedia.
`;

export const guide = () => draftGuide(GUIDE_MD);

/** Catálogo con 12 obras de artistas distintos; la 7 y la 8 comparten artista. */
export function curatorWorld() {
  const works: Work[] = Array.from({ length: 12 }, (_, i) =>
    work(i + 1, i + 1 === 8 ? { artistId: 'art_7' } : {}),
  );
  return world(works);
}

/** Programa: 1/2 (pasado), 11/2 (dentro del tramo) y 20/2 (futuro), con enlaces de Spotify. */
export async function seedSchedule(w: ReturnType<typeof curatorWorld>) {
  const past = await w.approved(1);
  await w.service.assign('2027-02-01', past);
  const inside = await w.approved(2);
  await w.service.assign('2027-02-11', inside);
  const future = await w.approved(3);
  await w.service.assign('2027-02-20', future);
  await w.service.setVeto('artist', 'art_9', true, { reason: 'veto de prueba' });
  await seedEphemeris(
    w.store,
    verifiedEphemeris(4, { id: 'eph_verifiedverified', month: 2, day: 10, year: 1997 }),
  );
  await seedEphemeris(
    w.store,
    verifiedEphemeris(5, {
      id: 'eph_pendingpendingpe',
      identity: 'work|wrk_5|release',
      month: 2,
      day: 12,
      status: 'pending',
    }),
  );
  return { past, inside, future };
}

export function factSheetFor(n: number): FactSheet {
  return {
    workId: `wrk_${n}`,
    recordingId: `rec_${n}`,
    facts: [
      {
        id: 'f-title',
        field: 'title',
        value: `Tema ${n}`,
        source: 'editorial',
        confidence: 'high',
      },
      { id: 'f-year', field: 'year', value: 1990, source: 'editorial', confidence: 'high' },
    ],
  };
}

export function candidateFor(n: number, extra: Partial<CuratorCandidate> = {}): CuratorCandidate {
  return {
    origin: 'catalog',
    title: `Tema ${n}`,
    artist: `Artista art_${n}`,
    workId: `wrk_${n}`,
    recordingId: `rec_${n}`,
    exploration: false,
    unfamiliar: false,
    rationale: {
      artistic: 'La atmósfera y la voz sostienen la canción.',
      recognition: [{ kind: 'listens', factRef: 'f-title' }],
      facts: ['f-year'],
      uncertainty: [],
      versions: { rules: RULES_VERSION, guide: 'g', prompt: 'p', model: 'm' },
    },
    ...extra,
  };
}

export const passing = (): ValidationOutcome => ({
  rulesVersion: RULES_VERSION,
  blocking: [],
  review: [],
  warnings: [],
  via: 'fake',
});

/** Selector simulado: por fecha, la obra indicada; llama una vez al modelo para medir uso. */
export function fakeSelector(
  plan: Record<string, Partial<SelectionResult> & { n?: number }>,
): Selector & { seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    async select({ date }, env) {
      seen.push(date);
      await env.model.complete({
        purpose: 'select',
        promptVersion: env.versions.prompt,
        instructions: 'select',
        input: { date, past: env.context.past.length },
        schema: {},
      });
      const step = plan[date] ?? {};
      const n = step.n ?? 6;
      return {
        candidate: candidateFor(n),
        factSheet: factSheetFor(n),
        validation: passing(),
        alternatives: [],
        errors: [],
        ...step,
      };
    },
  };
}

export const goodNotes = (): { notes: DraftNotes; verification: NoteVerification } => ({
  notes: {
    es: 'Una canción de 1990 con una voz que se queda.',
    en: 'A 1990 song with a voice that stays.',
    claims: [
      { language: 'es', text: 'de 1990', kind: 'fact', factRef: 'f-year' },
      { language: 'es', text: 'una voz que se queda', kind: 'appreciation' },
    ],
    attempts: 1,
  },
  verification: { findings: [], status: 'verified', confidence: 'high' },
});

export function fakeNotes(
  result: () => { notes: DraftNotes; verification: NoteVerification } = goodNotes,
): NoteStage & { calls: number } {
  const stage = {
    calls: 0,
    draft() {
      stage.calls += 1;
      return Promise.resolve(result());
    },
  };
  return stage;
}

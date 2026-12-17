import type { Work } from '../../../src/catalog/types.ts';
import type { Claim, ShadowProposal, ShadowRun } from '../../../src/curator/types.ts';

export const versions = {
  rules: 'rules-1',
  guide: 'v1',
  prompt: 'curator-prompts-1',
  model: 'fake',
};

export function run(runId: string, from: string, to: string, startedAt: string): ShadowRun {
  return {
    runId,
    inputHash: `hash-${runId}`,
    from,
    to,
    startedAt,
    finishedAt: startedAt,
    trigger: 'command',
    versions,
    metrics: {
      dates: 0,
      proposed: 0,
      needsReview: 0,
      rejectedByRules: 0,
      failed: 0,
      hardRuleViolations: 0,
      blockedChoices: 0,
      unsupportedClaims: 0,
      redrafts: 0,
      exploration: 0,
      unfamiliar: 0,
      withEphemeris: 0,
      usage: { calls: 3, inputTokens: 100, outputTokens: 40 },
    },
    schemaVersion: 1,
  };
}

export interface ProposalOptions {
  status?: ShadowProposal['status'];
  workId?: string;
  title?: string;
  exploration?: boolean;
  ephemerisId?: string;
  origin?: 'model' | 'catalog';
  es?: string;
  claims?: Claim[];
  verification?: 'verified' | 'flagged';
  blocking?: string[];
  attempts?: number;
  scheduled?: string;
}

export function proposal(date: string, runId: string, o: ProposalOptions = {}): ShadowProposal {
  const workId = o.workId ?? `wrk_${date}`;
  return {
    runId,
    date,
    status: o.status ?? 'proposed',
    candidate: {
      origin: o.origin ?? 'model',
      title: o.title ?? `Song ${date}`,
      artist: `Artist ${workId}`,
      workId,
      recordingId: `rec_${workId}`,
      exploration: o.exploration ?? false,
      ...(o.ephemerisId && { ephemerisId: o.ephemerisId }),
      rationale: { artistic: 'atmósfera', recognition: [], facts: [], uncertainty: [], versions },
      unfamiliar: false,
    },
    alternatives: [],
    factSheet: {
      workId,
      recordingId: `rec_${workId}`,
      facts: [{ id: 'f1', field: 'year', value: 1991, source: 'musicbrainz', confidence: 'high' }],
    },
    notes: {
      es: o.es ?? `Una canción distinta para el ${date} con su propio clima`,
      en: 'A song with its own mood',
      claims: o.claims ?? [{ language: 'es', text: 'Salió en 1991', kind: 'fact', factRef: 'f1' }],
      attempts: o.attempts ?? 1,
    },
    verification: { findings: [], status: o.verification ?? 'verified', confidence: 'high' },
    validation: {
      rulesVersion: 'rules-1',
      blocking: (o.blocking ?? []).map((rule) => ({ rule, code: 'X', message: 'blocked' })),
      review: [],
      warnings: [],
      via: 'propose+assign(dry-run)',
    },
    ...(o.scheduled && { scheduled: { entryId: `ent_${date}`, workId: o.scheduled } }),
    errors: [],
    versions,
  };
}

export function work(
  id: string,
  o: { artistId?: string; year?: number; genre?: string; rank?: number } = {},
): Work {
  return {
    id,
    artistIds: [o.artistId ?? `art_${id}`],
    recordings: [
      {
        id: `rec_${id}`,
        title: id,
        artistId: o.artistId ?? `art_${id}`,
        credit: 'Artist',
        type: 'studio',
        isrcs: [],
        ...(o.year !== undefined && { year: { value: o.year, source: 'musicbrainz' } }),
      },
    ],
    genreSignals: o.genre ? [{ name: o.genre, scope: 'specific', source: 'musicbrainz' }] : [],
    recognition:
      o.rank !== undefined ? { artistRank: { value: o.rank, source: 'listenbrainz' } } : {},
  } as unknown as Work;
}

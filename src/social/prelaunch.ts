/**
 * Pruebas de prelanzamiento en los perfiles reales. No consumen fecha, número ni registro `DIST`
 * oficial: tienen clave `pre_<id>`, partición `DISTPRE`, la marca de prueba visible y contenido que
 * da el operador, nunca una canción programada que todavía no se publicó.
 */
import { getEditorialDate } from '../shared/dates.ts';
import { coreTitle, normalizeArtist } from '../shared/text.ts';
import { findDescriptionIssues } from '../tracks/description.ts';
import type { ChannelDependencies } from './distribute.ts';
import { SITE_ORIGIN } from './edition.ts';
import { deliver, type RunResult } from './run.ts';
import {
  PREVIEW_EDITION_LABEL,
  type RomanizedNames,
  type SocialChannelClient,
  type SocialEdition,
} from './types.ts';

export const PRELAUNCH_LABEL = PREVIEW_EDITION_LABEL;
/** Minúsculas, dígitos y guiones; empieza con letra para no confundirse con una fecha. */
const PRELAUNCH_ID = /^[a-z][a-z0-9-]{2,39}$/;

export interface PrelaunchSample {
  title: string;
  artist: string;
  album: string;
  romanized?: RomanizedNames;
  releaseYear: number;
  /** Nota en inglés, con las mismas reglas que `descriptionEn`. */
  note: string;
}

export interface PrelaunchRequest {
  id: string;
  /** Formato que se ensaya: el de la ordinaria o el de la extraordinaria. */
  format: 'daily' | 'extra';
  sample: PrelaunchSample;
}

/** Canciones programadas (ordinarias y extraordinarias) que todavía no son públicas. */
export interface ScheduledGuard {
  upcoming(now: Date): Promise<{ title: string; artist: string }[]>;
}

export type PrelaunchBuild =
  | { ok: true; edition: SocialEdition }
  | {
      ok: false;
      reason: 'INVALID_ID' | 'INVALID_SAMPLE' | 'INVALID_ENGLISH_NOTE' | 'SAMPLE_IS_SCHEDULED';
    };

export async function buildPrelaunchEdition(
  deps: { now(): Date; guard: ScheduledGuard },
  request: PrelaunchRequest,
): Promise<PrelaunchBuild> {
  const { id, format, sample } = request;
  if (!PRELAUNCH_ID.test(id)) return { ok: false, reason: 'INVALID_ID' };
  if (
    ![sample.title, sample.artist, sample.album].every((v) => typeof v === 'string' && v.trim()) ||
    (sample.romanized !== undefined &&
      (!sample.romanized ||
        typeof sample.romanized !== 'object' ||
        Object.entries(sample.romanized).some(
          ([key, value]) =>
            !['title', 'artist', 'album'].includes(key) ||
            typeof value !== 'string' ||
            !value.trim(),
        ))) ||
    !Number.isInteger(sample.releaseYear)
  ) {
    return { ok: false, reason: 'INVALID_SAMPLE' };
  }
  if (findDescriptionIssues(sample.note).length > 0) {
    return { ok: false, reason: 'INVALID_ENGLISH_NOTE' };
  }
  const now = deps.now();
  const title = coreTitle(sample.title);
  const artist = normalizeArtist(sample.artist);
  const scheduled = await deps.guard.upcoming(now);
  if (scheduled.some((s) => coreTitle(s.title) === title && normalizeArtist(s.artist) === artist)) {
    return { ok: false, reason: 'SAMPLE_IS_SCHEDULED' };
  }
  return {
    ok: true,
    edition: {
      key: `pre_${id}`,
      kind: 'prelaunch',
      editionDate: getEditorialDate(now),
      title: sample.title,
      artist: sample.artist,
      album: sample.album,
      ...(sample.romanized && { romanized: sample.romanized }),
      releaseYear: sample.releaseYear,
      note: sample.note,
      permalink: `${SITE_ORIGIN}/en#prelaunch-${id}`,
      prelaunch: { format, label: PRELAUNCH_LABEL },
    },
  };
}

/** Publica (o reconcilia) la prueba en cada canal, aislado y solo en `DISTPRE`. */
export async function publishPrelaunch(
  deps: ChannelDependencies,
  clients: SocialChannelClient[],
  edition: SocialEdition,
): Promise<RunResult[]> {
  if (edition.kind !== 'prelaunch' || !edition.prelaunch) {
    throw new Error('Only prelaunch editions can be published as a test');
  }
  const results: RunResult[] = [];
  for (const client of clients) {
    try {
      results.push(await deliver(deps, client, edition, 'prelaunch'));
    } catch (error) {
      results.push({
        key: edition.key,
        channel: client.channel,
        status: 'FAILED',
        error: error instanceof Error ? error.name : 'Unknown',
      });
    }
  }
  return results;
}

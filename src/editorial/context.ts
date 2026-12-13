/** Traduce el catálogo canónico a los hechos que evalúan las reglas. */
import { createHash } from 'node:crypto';
import type { CatalogRepository } from '../catalog/repository.ts';
import type { Artist, Recording, Work } from '../catalog/types.ts';
import { titleKeyOf } from '../catalog/ids.ts';
import { coreTitle } from '../shared/text.ts';
import { findDescriptionIssues } from '../tracks/description.ts';
import type { Candidate } from './rules.ts';
import type { Entry, Veto } from './types.ts';

export interface Song {
  work: Work;
  recording: Recording;
  artist: Artist | null;
}

const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);

export async function loadSong(
  catalog: CatalogRepository,
  work: Work,
  recordingId: string,
): Promise<Song | null> {
  const recording = work.recordings.find((r) => r.id === recordingId);
  if (!recording) return null;
  return { work, recording, artist: await catalog.getArtist(recording.artistId) };
}

export function candidateOf({ work, recording, artist }: Song, entry?: Entry): Candidate {
  const album = recording.album?.value;
  const year = recording.year?.value;
  return {
    workId: work.id,
    artistId: recording.artistId,
    artistName: recording.credit,
    relatedArtistIds: work.artistIds.filter((id) => id !== recording.artistId),
    relatedMbids: artist?.relations.map((r) => r.mbid) ?? [],
    ...(artist?.mbid && { artistMbid: artist.mbid.value }),
    titleKey: titleKeyOf(work.title.value),
    provisional: work.identity === 'provisional',
    ...(album !== undefined && { album, albumKey: coreTitle(album) }),
    ...(year !== undefined && { year }),
    genre: work.genre.value,
    confidence: work.confidence,
    recognized: Object.keys(work.recognition).length > 0,
    // Los casos complementarios no bloquean; el de género lo decide D-3.
    openCases: work.cases.flatMap((c) =>
      c.category === 'complementary' ||
      c.field === 'genre' ||
      (c.recordingId !== undefined && c.recordingId !== recording.id)
        ? []
        : [{ field: c.field, message: c.message }],
    ),
    ...(entry?.dateBound !== undefined && { dateBound: entry.dateBound }),
  };
}

/** Lo que una aprobación de selección da por bueno. El enlace externo queda fuera. */
export const fingerprintOf = (song: Song) => {
  const { work, recording } = song;
  const { openCases, confidence } = candidateOf(song);
  return hash([
    work.id,
    recording.id,
    work.title.value,
    recording.credit,
    recording.artistId,
    recording.album?.value ?? null,
    recording.year?.value ?? null,
    work.genre.value,
    // Un caso nuevo o una baja de confianza piden volver a decidir.
    openCases,
    confidence === 'low',
  ]);
};

export const notesHashOf = (entry: Entry) =>
  hash([entry.notes.es ?? null, entry.notes.en ?? null, entry.dateBound ?? null]);

export function noteIssues(entry: Entry): string[] {
  return (['es', 'en'] as const).flatMap((language) => {
    const note = entry.notes[language];
    return note === undefined
      ? [`falta la nota en ${language}`]
      : findDescriptionIssues(note).map((issue) => `nota ${language}: ${issue}`);
  });
}

export type EntryStatus = 'approved' | 'vetoed' | 'rejected' | 'stale' | 'review' | 'candidate';

export interface Approvals {
  status: EntryStatus;
  selection: boolean;
  notes: boolean;
}

/** Estado vigente: se deriva de las aprobaciones, los datos actuales y los vetos. */
export function approvalsOf(entry: Entry, song: Song, vetoes: (Veto | undefined)[]): Approvals {
  const revokedAfter = (at: string) =>
    vetoes.some((v) => v?.revokedAt !== undefined && v.revokedAt >= at);
  const selection =
    entry.selection !== undefined &&
    entry.selection.fingerprint === fingerprintOf(song) &&
    !revokedAfter(entry.selection.at);
  const notes =
    entry.notesApproval !== undefined &&
    entry.notesApproval.hash === notesHashOf(entry) &&
    noteIssues(entry).length === 0;
  const status: EntryStatus = vetoes.some((v) => v?.active)
    ? 'vetoed'
    : entry.state === 'rejected'
      ? 'rejected'
      : selection && notes
        ? 'approved'
        : entry.selection !== undefined && !selection
          ? 'stale'
          : entry.state === 'review'
            ? 'review'
            : 'candidate';
  return { status, selection, notes };
}

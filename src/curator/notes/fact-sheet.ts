/**
 * Ficha de hechos de una candidata: lo único que una nota o una justificación puede afirmar como
 * dato. Sale del catálogo canónico y de efemérides verificadas, con procedencia por dato. Nada de
 * Spotify: el catálogo no lo guarda y la ficha no lee enlaces. Lo de confianza baja no entra,
 * así que no se puede citar (política §6 y datos musicales, «Confianza»).
 */
import type { Confidence, Sourced } from '../../catalog/types.ts';
import type { Song } from '../../editorial/context.ts';
import type { IsoDate } from '../../shared/dates.ts';
import type { ContextEphemeris } from '../context.ts';
import type { Fact, FactSheet } from '../types.ts';

const citable = (confidence: Confidence) => confidence !== 'low';

function sourcedFact<T extends string | number>(
  id: string,
  field: string,
  data: Sourced<T> | undefined,
  value: T | undefined = data?.value,
): Fact[] {
  if (!data || value === undefined || !citable(data.confidence)) return [];
  if (typeof value === 'string' && !value.trim()) return [];
  return [
    {
      id,
      field,
      value,
      source: data.source,
      ...(data.reference !== undefined && { reference: data.reference }),
      confidence: data.confidence,
    },
  ];
}

/** Efemérides verificadas de esa fecha que se refieren a la obra o a su artista. */
export function ephemeridesFor(
  song: Pick<Song, 'work' | 'recording'>,
  date: IsoDate,
  ephemerides: readonly ContextEphemeris[],
): ContextEphemeris[] {
  const artists = new Set([song.recording.artistId, ...song.work.artistIds]);
  return ephemerides.filter(
    (e) =>
      e.date === date &&
      (e.workIds.includes(song.work.id) || e.artistIds.some((id) => artists.has(id))),
  );
}

function ephemerisFacts(e: ContextEphemeris): Fact[] {
  const base = `eph.${e.ephemerisId}`;
  const common = {
    source: 'ephemeris' as const,
    reference: e.ephemerisId,
    confidence: 'high' as const,
  };
  const facts: Fact[] = [
    { id: base, field: e.mourning ? 'ephemeris.mourning' : 'ephemeris', value: e.label, ...common },
  ];
  if (e.year !== undefined) {
    facts.push({ id: `${base}.year`, field: 'ephemeris.year', value: e.year, ...common });
  }
  if (e.anniversary !== undefined) {
    facts.push({
      id: `${base}.anniversary`,
      field: 'ephemeris.anniversary',
      value: e.anniversary,
      ...common,
    });
  }
  return facts;
}

/**
 * Arma la ficha. `ephemerides` son las del contexto (ya filtradas como verificadas); solo entran
 * las de la fecha relacionadas con la canción. Los ids son estables para la misma canción y fecha.
 */
export function buildFactSheet(
  song: Song,
  date: IsoDate,
  ephemerides: readonly ContextEphemeris[] = [],
): FactSheet {
  const { work, recording, artist } = song;
  const credit = artist?.name ?? work.credit;
  const facts: Fact[] = [
    ...sourcedFact('title', 'title', work.title),
    ...sourcedFact('artist', 'artist', credit, recording.credit),
    ...sourcedFact('album', 'album', recording.album),
    ...sourcedFact('year', 'year', recording.year),
  ];
  if (work.genre.value === 'accepted' && citable(work.genre.confidence)) {
    const names = [
      ...new Set(work.genreSignals.filter((s) => s.scope === 'specific').map((s) => s.name.trim())),
    ].filter(Boolean);
    names.forEach((name, index) => {
      const signal = work.genreSignals.find(
        (s) => s.scope === 'specific' && s.name.trim() === name,
      );
      facts.push({
        id: `genre.${index + 1}`,
        field: 'genre',
        value: name,
        source: signal?.source ?? work.genre.source,
        confidence: work.genre.confidence,
      });
    });
  }
  const { recognition } = work;
  facts.push(
    ...sourcedFact('recognition.artistRank', 'recognition.artistRank', recognition.artistRank),
    ...sourcedFact('recognition.listens', 'recognition.listens', recognition.listens),
    ...sourcedFact('recognition.wikidata', 'recognition.wikidata', recognition.wikidataItem),
  );
  for (const e of ephemeridesFor(song, date, ephemerides)) facts.push(...ephemerisFacts(e));
  return { workId: work.id, recordingId: recording.id, facts };
}

/** `factRef` citados que la ficha no tiene. */
export function unknownFactRefs(sheet: FactSheet, refs: readonly string[]): string[] {
  const known = new Set(sheet.facts.map((f) => f.id));
  return [...new Set(refs.filter((ref) => !known.has(ref)))];
}

/** Hechos de efeméride de la ficha: citarlos liga la nota a la fecha (`dateBound`). */
export const isEphemerisFact = (fact: Fact) => fact.source === 'ephemeris';

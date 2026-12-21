/**
 * Contexto que recibe el curador: un paquete acotado, no el historial entero. Se arma con una
 * lista de campos permitidos tomada del modelo editorial, el catálogo canónico y las efemérides
 * verificadas. Nunca incluye enlaces, identificadores ni datos de Spotify (política §2).
 */
import { createHash } from 'node:crypto';
import type { CatalogRepository } from '../catalog/repository.ts';
import { preferredRecording, type Work } from '../catalog/types.ts';
import type { EphemerisRepository } from '../ephemeris/repository.ts';
import { addDays, type IsoDate } from '../shared/dates.ts';
import {
  ALBUM_WINDOW_DAYS,
  ARTIST_WINDOW_DAYS,
  ARTIST_YEARLY_REFERENCE,
  RELATED_WINDOW_DAYS,
  RULES_VERSION,
  type Day,
  type EditorialEvent,
  type Entry,
  type Veto,
} from '../editorial/types.ts';
import type { EditorialReader, GuideSnapshot } from './guide.ts';
import { assertSpotifyFree } from './spotify-guard.ts';

export const CONTEXT_PAST_DAYS = 30;
export const CONTEXT_FUTURE_DAYS = 30;
export const CONTEXT_RECENT_DECISIONS = 20;
export const CONTEXT_RECENT_NOTES = 10;
/** Cuántos días hacia atrás se buscan decisiones en el historial. */
const DECISION_LOOKBACK_DAYS = 120;
const MAX_REASON = 200;
/** Más fechas por corrida no tienen sentido: la ventana editorial es de 30. */
export const MAX_RUN_DAYS = 31;

/** Resumen de reglas duras para el modelo. El motor determinista sigue decidiendo. */
export const HARD_RULES_SUMMARY: readonly string[] = [
  'D-1: a work appears at most once per calendar year.',
  `D-2: the same main artist needs at least ${ARTIST_WINDOW_DAYS} days between editions (only E-1/E-2 with verified evidence or a decision by Mati relax it).`,
  'D-3: excluded genres never enter (predominant rap/hip-hop, trap, reggaeton, cumbia and urban music of those categories); judge the song, not the artist.',
  'D-5/D-7: artist, title, album and original year must be verified in the catalog; open data cases go to review.',
  'D-10: vetoed works and artists are never proposed. Only a veto excludes: a rejection or postponement is not a ban.',
  `Soft: same album within ${ALBUM_WINDOW_DAYS} days, related artists within ${RELATED_WINDOW_DAYS} days and more than ${ARTIST_YEARLY_REFERENCE} songs of one artist in a year are warnings, not blocks.`,
  'The curator never creates extraordinary editions (only Mati requests them) and never changes pinned, protected or visible dates.',
];

/** Canción programada, en campos cortos. */
export interface ContextSong {
  date: IsoDate;
  workId: string;
  artistId: string;
  title: string;
  artist: string;
  album?: string;
  year?: number;
  genre?: string;
  /** `approved` o el estado de la propuesta programada. */
  state: string;
}

export interface ContextEphemeris {
  ephemerisId: string;
  date: IsoDate;
  kind: string;
  label: string;
  year?: number;
  anniversary?: number;
  priority?: string;
  mourning: boolean;
  workIds: string[];
  artistIds: string[];
}

export interface ContextDecision {
  at: string;
  action: string;
  date?: IsoDate;
  workId?: string;
  artistId?: string;
  title?: string;
  artist?: string;
  reason?: string;
}

export interface ContextVeto {
  scope: 'work' | 'artist';
  targetId: string;
  name?: string;
}

export interface ContextPrecedent {
  id: string;
  summary: string;
  artist?: string;
  genre?: string;
  era?: string;
}

export interface ContextNote {
  date: IsoDate;
  title: string;
  artist: string;
  es?: string;
  en?: string;
}

export interface CuratorContext {
  targetDates: IsoDate[];
  guide: { version: string; markdown: string };
  rules: { version: string; summary: readonly string[] };
  past: ContextSong[];
  /** Programadas después del tramo pedido: las propuestas deben convivir con ellas. */
  future: ContextSong[];
  ephemerides: ContextEphemeris[];
  vetoes: ContextVeto[];
  precedents: ContextPrecedent[];
  decisions: ContextDecision[];
  /** Notas aprobadas recientes: solo para no repetir estructura al redactar. */
  recentNotes: ContextNote[];
}

export interface ContextSources {
  reader: EditorialReader;
  catalog: CatalogRepository;
  ephemerides: EphemerisRepository;
}

const DECISION_ACTIONS = new Set([
  'approved',
  'rejected',
  'postponed',
  'vetoed',
  'veto-revoked',
  'replaced',
]);

const clip = (text: string, max = MAX_REASON) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** Un texto libre que mencione Spotify no viaja: se omite en vez de fallar toda la corrida. */
function safeText(text: string | undefined): string | undefined {
  if (!text?.trim()) return undefined;
  try {
    assertSpotifyFree(text);
    return clip(text.trim());
  } catch {
    return undefined;
  }
}

export function datesBetween(from: IsoDate, to: IsoDate): IsoDate[] {
  const dates: IsoDate[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  return dates;
}

export const contextHashOf = (context: CuratorContext) =>
  createHash('sha256').update(JSON.stringify(context)).digest('hex').slice(0, 32);

function songOf(work: Work, recordingId: string | undefined, date: IsoDate, state: string) {
  const recording = work.recordings.find((r) => r.id === recordingId) ?? preferredRecording(work);
  const song: ContextSong = {
    date,
    workId: work.id,
    artistId: recording?.artistId ?? work.artistIds[0] ?? '',
    title: work.title.value,
    artist: recording?.credit ?? work.credit.value,
    genre: work.genre.value,
    state,
  };
  if (recording?.album) song.album = recording.album.value;
  if (recording?.year) song.year = recording.year.value;
  return song;
}

export async function buildCuratorContext(
  { reader, catalog, ephemerides }: ContextSources,
  { from, to, guide, now }: { from: IsoDate; to: IsoDate; guide: GuideSnapshot; now: Date },
): Promise<CuratorContext> {
  const targetDates = datesBetween(from, to);
  if (targetDates.length === 0 || targetDates.length > MAX_RUN_DAYS) {
    throw new RangeError(`El tramo debe tener entre 1 y ${MAX_RUN_DAYS} fechas`);
  }
  const works = new Map<string, Work | null>();
  const work = async (id: string) => {
    if (!works.has(id)) works.set(id, await catalog.getWork(id));
    return works.get(id) ?? null;
  };
  const entries = new Map<string, Entry | null>();
  const entry = async (id: string) => {
    if (!entries.has(id)) {
      entries.set(id, ((await reader.get('ENTRY', id))?.data as Entry | undefined) ?? null);
    }
    return entries.get(id) ?? null;
  };

  async function scheduled(start: IsoDate, end: IsoDate) {
    const days = (await reader.list('DAY', { from: start, to: end })).map((i) => i.data as Day);
    const songs: { song: ContextSong; entry: Entry }[] = [];
    for (const day of days) {
      if (!day.entryId) continue;
      const found = await entry(day.entryId);
      const w = found && (await work(found.workId));
      if (!found || !w) continue;
      songs.push({ song: songOf(w, found.recordingId, day.date, found.state), entry: found });
    }
    return songs;
  }

  const past = await scheduled(addDays(from, -CONTEXT_PAST_DAYS), addDays(from, -1));
  const future = await scheduled(addDays(to, 1), addDays(to, CONTEXT_FUTURE_DAYS));

  const occurrences = await ephemerides.occurrences(from, to);
  const ephemerisList: ContextEphemeris[] = occurrences
    .filter((o) => o.ephemeris.status === 'verified')
    .map((o) => ({
      ephemerisId: o.ephemerisId,
      date: o.date,
      kind: o.ephemeris.kind,
      label: safeText(o.ephemeris.label) ?? o.ephemeris.kind,
      ...(o.ephemeris.year !== undefined && { year: o.ephemeris.year }),
      ...(o.anniversary !== undefined && { anniversary: o.anniversary }),
      ...(o.priority && { priority: o.priority.level }),
      mourning: o.ephemeris.mourning,
      workIds: [...o.ephemeris.entities.workIds],
      artistIds: [...o.ephemeris.entities.artistIds],
    }));

  const vetoes: ContextVeto[] = [];
  for (const item of await reader.list('VETO')) {
    const veto = item.data as Veto;
    if (!veto.active) continue;
    const name =
      veto.scope === 'work'
        ? (await work(veto.targetId))?.title.value
        : (await catalog.getArtist(veto.targetId))?.name.value;
    vetoes.push({ scope: veto.scope, targetId: veto.targetId, ...(name && { name }) });
  }

  const precedents: ContextPrecedent[] = (await reader.list('PRECEDENT')).flatMap((item) => {
    const data = item.data as Partial<ContextPrecedent> | undefined;
    const summary = safeText(data?.summary);
    if (!summary) return [];
    return [
      {
        id: item.date,
        summary,
        ...(data?.artist && { artist: clip(data.artist, 80) }),
        ...(data?.genre && { genre: clip(data.genre, 80) }),
        ...(data?.era && { era: clip(data.era, 40) }),
      },
    ];
  });

  const since = new Date(now.getTime() - DECISION_LOOKBACK_DAYS * 86_400_000).toISOString();
  const years = [...new Set([since.slice(0, 4), now.toISOString().slice(0, 4)])];
  const events: EditorialEvent[] = [];
  for (const year of years) {
    const items = await reader.list(`EVENT#${year}`, { from: since, to: `${year}-12-31T99` });
    events.push(...items.map((i) => i.data as EditorialEvent));
  }
  const decisions: ContextDecision[] = [];
  for (const event of events
    .filter((e) => DECISION_ACTIONS.has(e.action) && e.actor === 'mati')
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, CONTEXT_RECENT_DECISIONS)) {
    const w = event.workId ? await work(event.workId) : null;
    const reason = safeText(event.reason);
    decisions.push({
      at: event.at,
      action: event.action,
      ...(event.date && { date: event.date }),
      ...(event.workId && { workId: event.workId }),
      ...(event.artistId && { artistId: event.artistId }),
      ...(w && { title: w.title.value, artist: w.credit.value }),
      ...(reason && { reason }),
    });
  }

  const recentNotes: ContextNote[] = past
    .filter(({ entry: e }) => e.state === 'approved' && (e.notes.es || e.notes.en))
    .slice(-CONTEXT_RECENT_NOTES)
    .map(({ song, entry: e }) => {
      const es = safeText(e.notes.es);
      const en = safeText(e.notes.en);
      return {
        date: song.date,
        title: song.title,
        artist: song.artist,
        ...(es && { es }),
        ...(en && { en }),
      };
    });

  const context: CuratorContext = {
    targetDates,
    guide: { version: guide.version, markdown: guide.markdown },
    rules: { version: RULES_VERSION, summary: HARD_RULES_SUMMARY },
    past: past.map((p) => p.song),
    future: future.map((f) => f.song),
    ephemerides: ephemerisList,
    vetoes,
    precedents,
    decisions,
    recentNotes,
  };
  // Red de seguridad: si algo de Spotify se coló por un campo permitido, no se envía nada.
  assertSpotifyFree(context);
  return context;
}

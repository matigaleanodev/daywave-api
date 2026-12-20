/**
 * Control de preparación de la reproducción: resuelve bajo demanda las ediciones programadas de
 * un tramo y los respaldos del banco, y devuelve solo veredictos propios. Ningún ID, URL ni dato
 * del proveedor sale de aquí: la salida se puede leer o compartir sin exponer contenido de Spotify.
 */
import type { CatalogRepository } from '../catalog/repository.ts';
import { verdictOf, type PlaybackResolver, type ResolutionVerdict } from '../links/playback.ts';
import { addDays, type IsoDate } from '../shared/dates.ts';
import { loadSong } from './context.ts';
import { playbackQueryOf } from './playback-query.ts';
import { identificationOf } from './identification.ts';
import type { EditorialStore } from './store.ts';
import type { Day, Entry } from './types.ts';

export type ReadinessVerdict =
  ResolutionVerdict | 'sin-edicion' | 'sin-identificacion' | 'sin-datos';

export interface ReadinessRow {
  /** Fecha programada o `respaldo N`. */
  key: string;
  verdict: ReadinessVerdict;
}

export async function checkPlaybackReadiness({
  store,
  catalog,
  resolver,
  from,
  days,
}: {
  store: EditorialStore;
  catalog: CatalogRepository;
  resolver: PlaybackResolver;
  from: IsoDate;
  days: number;
}): Promise<ReadinessRow[]> {
  async function verdictOfEntry(entryId: string | undefined): Promise<ReadinessVerdict> {
    if (!entryId) return 'sin-edicion';
    const entry = (await store.get('ENTRY', entryId))?.data as Entry | undefined;
    if (!entry) return 'sin-datos';
    const linkData = (await store.get('LINK', `spotify#${entry.recordingId}`))?.data;
    const link = identificationOf(linkData as Parameters<typeof identificationOf>[0]);
    if (!link) return 'sin-identificacion';
    const work = await catalog.getWork(entry.workId);
    const song = work && (await loadSong(catalog, work, entry.recordingId));
    if (!song) return 'sin-datos';
    return verdictOf(await resolver.resolve(playbackQueryOf(song, link)));
  }

  const rows: ReadinessRow[] = [];
  const to = addDays(from, days - 1);
  const scheduled = new Map(
    (await store.list('DAY', { from, to })).map((item) => [
      (item.data as Day).date,
      item.data as Day,
    ]),
  );
  for (let date = from; date <= to; date = addDays(date, 1)) {
    rows.push({ key: date, verdict: await verdictOfEntry(scheduled.get(date)?.entryId) });
  }
  const bank = (await store.get('BANK', 'current'))?.data as { entryIds?: unknown } | undefined;
  const ids = Array.isArray(bank?.entryIds) ? bank.entryIds : [];
  for (const [index, id] of ids.entries()) {
    rows.push({
      key: `respaldo ${index + 1}`,
      verdict: await verdictOfEntry(typeof id === 'string' ? id : undefined),
    });
  }
  return rows;
}

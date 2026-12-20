import type { LinkProvider, LinkResult } from '../links/link-provider.ts';
import type { CatalogRepository } from './repository.ts';
import type { Resolver, SongInput, SourceFailure } from './resolve.ts';
import { CatalogInputError, type CatalogService, type SaveOutcome } from './service.ts';

export interface ImportItem {
  /** Fecha de la edición o posición en el banco: identifica la fila, no la obra. */
  key: string;
  input: SongInput;
}

export interface ImportRow {
  key: string;
  title: string;
  artist: string;
  album?: string;
  year?: number;
  workId: string;
  recordingId: string;
  outcome: SaveOutcome;
  failures: SourceFailure[];
}

/**
 * Resultado propio guardado en `spotify-links.json`: veredicto, método, motivos y fecha. Nunca el ID
 * ni la URL de la pista (política de cero persistencia de Spotify).
 */
export type StoredLink = Pick<LinkResult, 'verdict' | 'method' | 'reasons' | 'checkedAt'> & {
  recordingId: string;
};
/** Por `recordingId`. */
export type LinkFile = Record<string, StoredLink>;

/** Solo los campos propios de un resultado: descarta `trackId`, `url` y cualquier otro. */
export function storedLinkOf(recordingId: string, result: Partial<LinkResult>): StoredLink {
  return {
    recordingId,
    verdict: result.verdict ?? 'error',
    ...(result.method && { method: result.method }),
    reasons: [...(result.reasons ?? [])],
    checkedAt: result.checkedAt ?? '',
  };
}

/**
 * Lee un archivo de enlaces, también uno anterior a la política: los `trackId`/`url` que traiga se
 * ignoran y, si se vuelve a escribir, sale sin ellos.
 */
export function parseLinkFile(raw: unknown): LinkFile {
  const file: LinkFile = {};
  for (const [key, value] of Object.entries(record(raw))) {
    const item = record(value) as Partial<LinkResult> & { recordingId?: unknown };
    file[key] = storedLinkOf(typeof item.recordingId === 'string' ? item.recordingId : key, item);
  }
  return file;
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : undefined);

/** Acepta la programación aprobada (`editions` + `reserve`) o una lista `[{title, artist}]`. */
export function parseImportFile(
  json: unknown,
  { useEditorialIds = true, reference = 'archivo de importación' } = {},
): ImportItem[] {
  const root = record(json);
  const rows: [string, unknown][] = Array.isArray(json)
    ? json.map((row, i) => [`item-${i + 1}`, row])
    : [
        ...(Array.isArray(root.editions) ? root.editions : []).map((row, i): [string, unknown] => [
          text(record(row).date) ?? `edicion-${i + 1}`,
          row,
        ]),
        ...(Array.isArray(root.reserve) ? root.reserve : []).map((row, i): [string, unknown] => [
          `reserva-${i + 1}`,
          row,
        ]),
      ];
  if (rows.length === 0) throw new CatalogInputError('El archivo no tiene canciones');
  return rows.map(([key, raw]) => {
    const row = record(raw);
    const ids = record(row.musicbrainz);
    const title = text(row.title);
    const artist = text(row.artist);
    if (!title || !artist) throw new CatalogInputError(`${key}: faltan título o artista`);
    return {
      key,
      input: {
        title,
        artist,
        editorial: {
          album: text(row.album),
          year: typeof row.originalYear === 'number' ? row.originalYear : undefined,
          artistMbid: useEditorialIds ? text(ids.artist) : undefined,
          recordingMbid: useEditorialIds ? text(ids.recording) : undefined,
          reference,
        },
      },
    };
  });
}

export interface ImportDependencies {
  resolve: Resolver;
  service: CatalogService;
  repository: CatalogRepository;
  /** Sin proveedor no se resuelven enlaces. */
  links?: { provider: LinkProvider; file: LinkFile } | undefined;
  onRow?: (row: ImportRow) => Promise<void> | void;
}

export async function importSongs(
  items: readonly ImportItem[],
  { resolve, service, repository, links, onRow }: ImportDependencies,
): Promise<ImportRow[]> {
  const rows: ImportRow[] = [];
  for (const { key, input } of items) {
    const { draft, failures } = await resolve(input);
    const { outcome, work, recordingId } = await service.save(draft, {
      failed: failures.map((f) => f.source),
    });
    const recording = work.recordings.find((r) => r.id === recordingId)!;
    const row: ImportRow = {
      key,
      title: input.title,
      artist: input.artist,
      ...(recording.album && { album: recording.album.value }),
      ...(recording.year && { year: recording.year.value }),
      workId: work.id,
      recordingId: recording.id,
      outcome,
      failures,
    };
    // Un enlace verificado no se vuelve a buscar: repetir la importación no lo cambia.
    if (links && links.file[recording.id]?.verdict !== 'verified') {
      const artist = await repository.getArtist(recording.artistId);
      const result = await links.provider.resolve({
        title: input.title,
        artist: artist?.name.value ?? input.artist,
        altArtists: [input.artist],
        altTitles: [recording.title],
        album: recording.album?.value,
        isrcs: recording.isrcs,
        durationMs: recording.durationMs,
      });
      // Un fallo del proveedor no reemplaza el candidato que ya había para revisar.
      const previous = links.file[recording.id];
      if (result.verdict !== 'error' || !previous || previous.verdict === 'error') {
        links.file[recording.id] = storedLinkOf(recording.id, result);
      }
    }
    rows.push(row);
    await onRow?.(row);
  }
  return rows;
}

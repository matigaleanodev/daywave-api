import type { ImportRow, LinkFile } from './import.ts';
import type { RequestStats } from './sources/http.ts';
import type { Work } from './types.ts';

export interface RunInfo {
  startedAt: string;
  durationMs: number;
  requests: RequestStats[];
  outcomes: Record<string, number>;
}

export interface ImportRun {
  rows: ImportRow[];
  runs: RunInfo[];
}

export type RowState = 'resolved' | 'ambiguous' | 'pending';

/** Los casos de la grabación de la fila: los sin grabación son de la preferida. */
const casesOf = (work: Work, recordingId: string) =>
  work.cases.filter(
    (c) => c.field === 'identity' || (c.recordingId ?? work.preferredRecordingId) === recordingId,
  );
const blocking = (work: Work, recordingId: string) =>
  casesOf(work, recordingId).filter((c) => c.category !== 'complementary');

/**
 * Ambigua: hay una discrepancia que decidir. Pendiente: falta un dato necesario, el enlace o
 * MusicBrainz falló. Lo complementario (Wikidata, género automático) no bloquea.
 */
export function rowState(work: Work, row: ImportRow, links: LinkFile): RowState {
  const link = links[row.recordingId];
  if (
    blocking(work, row.recordingId).some((c) => c.category === 'discrepancy') ||
    link?.verdict === 'review'
  ) {
    return 'ambiguous';
  }
  const failed = row.failures.some((f) => f.source === 'musicbrainz');
  return blocking(work, row.recordingId).length > 0 || failed || link?.verdict !== 'verified'
    ? 'pending'
    : 'resolved';
}

const cell = (value: unknown) => String(value ?? '—').replaceAll('|', '\\|');
const STATE_TITLES: Record<RowState, string> = {
  resolved: 'Resueltas',
  ambiguous: 'Ambiguas (necesitan decisión)',
  pending: 'Pendientes (datos faltantes)',
};

export function renderReport(run: ImportRun, works: readonly Work[], links: LinkFile): string {
  const byId = new Map(works.map((work) => [work.id, work]));
  const rows = run.rows.map((row) => {
    const work = byId.get(row.workId) as Work;
    const recording = work.recordings.find((r) => r.id === row.recordingId)!;
    return {
      row,
      work,
      recording,
      link: links[row.recordingId],
      state: rowState(work, row, links),
    };
  });
  const count = (predicate: (entry: (typeof rows)[number]) => boolean) =>
    rows.filter(predicate).length;
  /** Confirmado: la regla llega al mismo dato y no hay contradicción abierta. */
  const confirmed = (entry: (typeof rows)[number], field: 'album' | 'year') =>
    entry.recording[field] !== undefined &&
    entry.recording.observed?.[field] !== undefined &&
    !blocking(entry.work, entry.recording.id).some((c) => c.field === field);

  const lines = [
    '# Resolución del catálogo',
    '',
    `- Canciones: ${rows.length}`,
    `- Resueltas completamente: ${count((e) => e.state === 'resolved')}`,
    `- Ambiguas: ${count((e) => e.state === 'ambiguous')}`,
    `- Pendientes: ${count((e) => e.state === 'pending')}`,
    `- Álbumes confirmados por la regla: ${count((e) => confirmed(e, 'album'))}`,
    `- Años confirmados por la regla: ${count((e) => confirmed(e, 'year'))}`,
    `- Grabaciones identificadas: ${count((e) => e.recording.mbid !== undefined)}`,
    `- Grabaciones tomadas del dato aprobado: ${count((e) => e.recording.mbid?.source === 'editorial')}`,
    `- Obras enlazadas: ${count((e) => e.work.identity === 'linked')}`,
    `- Identidades provisionales: ${count((e) => e.work.identity === 'provisional')}`,
    `- Spotify verificados: ${count((e) => e.link?.verdict === 'verified')}`,
    `- Spotify a revisar: ${count((e) => e.link?.verdict === 'review')}`,
    `- Spotify sin resultado o sin intentar: ${count((e) => e.link?.verdict !== 'verified' && e.link?.verdict !== 'review')}`,
    '',
  ];
  for (const state of ['resolved', 'ambiguous', 'pending'] as const) {
    const group = rows.filter((e) => e.state === state);
    lines.push(`## ${STATE_TITLES[state]} (${group.length})`, '');
    if (group.length === 0) continue;
    lines.push(
      '| Fila | Canción | Artista | Álbum | Año | Identidad | Spotify | Estado |',
      '|---|---|---|---|---|---|---|---|',
      ...group.map(({ row, work, link }) => {
        // Sin URL ni ID: la reproducción se resuelve bajo demanda (cero persistencia de Spotify).
        const spotify = link
          ? `${link.verdict}${link.method ? ` · ${link.method}` : ''}`
          : 'sin intentar';
        const identity = `${work.identity === 'linked' ? 'obra' : 'provisional'} · ${work.confidence}`;
        const open = blocking(work, row.recordingId).length;
        const notes = `${open} abierto(s), ${casesOf(work, row.recordingId).length - open} informativo(s)`;
        return `| ${[row.key, row.title, row.artist, row.album, row.year, identity].map(cell).join(' | ')} | ${spotify} | ${notes} |`;
      }),
      '',
    );
  }

  lines.push('## Detalle por canción', '');
  for (const { row, work, recording, link } of rows) {
    lines.push(
      `### ${row.key} · ${row.title} — ${row.artist}`,
      '',
      `- Identidad: \`${work.id}\` (${work.identity}), grabación \`${recording.id}\``,
      `- MusicBrainz: obra ${work.mbWorkId?.value ?? '—'}, grabación ${recording.mbid?.value ?? '—'} (${recording.mbid?.source ?? '—'}), ISRC ${recording.isrcs.join(', ') || '—'}`,
      `- Álbum y año: ${recording.album?.value ?? '—'} (${recording.album?.source ?? '—'}, ${recording.album?.confidence ?? '—'}), ${recording.year?.value ?? '—'} (${recording.year?.source ?? '—'}); regla: ${recording.observed?.album ?? '—'}, ${recording.observed?.year ?? '—'}`,
      `- Confianza por dimensión: ${Object.entries(work.dimensions ?? {})
        .map(([k, v]) => `${k} ${v}`)
        .join(', ')}`,
      `- Publicación: primer sencillo ${recording.observed?.singleDate ?? '—'}, Wikidata ${recording.observed?.wikidataDate ?? '—'}`,
      `- Reconocimiento: escuchas de la grabación ${work.recognition.recordingListens?.value ?? 'sin dato'}, del título ${work.recognition.listens?.value ?? 'sin dato'}, puesto en el artista ${work.recognition.artistRank?.value ?? 'sin dato'}, Wikidata ${work.recognition.wikidataItem?.value ?? 'sin dato'}`,
      `- Género (clasificación automática): ${work.genre.value}; confianza de los datos: ${work.confidence}`,
      `- Spotify: ${link ? `${link.verdict}${link.reasons.length ? ` (${link.reasons.join(', ')})` : ''}` : 'sin intentar'}`,
      ...casesOf(work, recording.id).map(
        (c) =>
          `- ${c.category === 'complementary' ? 'Informativo' : c.category === 'discrepancy' ? 'Discrepancia' : 'Falta'} · ${c.field} (${c.kind}): ${c.message}${c.values ? ` — ${c.values.join(' / ')}` : ''}`,
      ),
      ...row.failures.map((f) => `- Error técnico · ${f.source} (${f.step}): ${f.error}`),
      '',
    );
  }

  lines.push('## Casos por categoría y campo', '');
  const pending = new Map<string, number>();
  for (const { work } of rows) {
    for (const c of work.cases) {
      const key = `${c.category} · ${c.field} · ${c.kind}`;
      pending.set(key, (pending.get(key) ?? 0) + 1);
    }
  }
  lines.push(...[...pending].sort().map(([key, n]) => `- ${key}: ${n}`), '');

  lines.push('## Corridas', '');
  for (const info of run.runs) {
    lines.push(
      `- ${info.startedAt}: ${(info.durationMs / 1000).toFixed(0)} s; ${Object.entries(
        info.outcomes,
      )
        .map(([k, v]) => `${k} ${v}`)
        .join(', ')}`,
      ...info.requests.map(
        (r) =>
          `  - ${r.host}: ${r.requests} pedidos, ${r.cacheHits} de caché, ${r.retries} reintentos, ${r.failures} fallos`,
      ),
    );
  }
  return `${lines.join('\n')}\n`;
}

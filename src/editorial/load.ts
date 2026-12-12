/**
 * Carga inicial de una programación aprobada sobre el modelo editorial (sesión 11a).
 *
 * Usa los mismos casos de uso que la CLI editorial: cada paso es una orden con identificador
 * determinista, así que repetir la carga devuelve lo ya hecho y una interrupción se recupera
 * repitiéndola. Sin `write`, todo se ensaya contra el destino real con escrituras en memoria.
 * No llama a Spotify: solo registra enlaces que la sesión 05 ya verificó.
 */
import type { ImportRow, LinkFile } from '../catalog/import.ts';
import type { CatalogSnapshot } from '../catalog/in-memory-repository.ts';
import {
  CatalogConflictError,
  type CatalogCommit,
  type CatalogRepository,
  type XrefWrite,
} from '../catalog/repository.ts';
import type { Artist, Work } from '../catalog/types.ts';
import { isIsoDate, type IsoDate } from '../shared/dates.ts';
import { EDITORIAL_MARKER } from '../tracks/legacy-guard.ts';
import { isPublicSomewhere } from '../tracks/publication.ts';
import { OverlayCatalog, OverlayEditorialStore } from './overlay.ts';
import {
  createEditorialService,
  EditorialError,
  type Command,
  type Outcome,
  type Publication,
} from './service.ts';
import type { EditorialStore } from './store.ts';
import type { Day, Entry, Notes } from './types.ts';

export interface ScheduleEdition {
  date: IsoDate;
  title: string;
  artist: string;
  /** `exacta` y `actualidad` atan las notas a la fecha; `2027` y `libre`, no. */
  dateLink: string;
  pinned: boolean;
  reason: string;
  notes: Notes;
}

export interface ScheduleReserve {
  key: string;
  title: string;
  artist: string;
}

export interface Schedule {
  editions: ScheduleEdition[];
  reserves: ScheduleReserve[];
}

export interface LoadInput {
  /** Nombre de la carga: forma los identificadores de cada paso. */
  run: string;
  schedule: Schedule;
  /** Filas de la importación de la sesión 05 (`import-run.json`), por fecha o `reserva-N`. */
  rows: ImportRow[];
  links: LinkFile;
  /** Catálogo canónico resuelto en la sesión 05: origen de las obras que falten en el destino. */
  source: CatalogSnapshot;
  /** Revisiones que Mati resolvió por escrito, por fecha o `reserva-N`. Nunca se suponen. */
  accepted?: Record<string, string[]>;
  /** Notas de X por fecha. `approved` solo lo marca Mati; por omisión quedan sin aprobar. */
  xNotes?: Record<IsoDate, XNoteInput>;
}

export interface XNoteInput {
  text: string;
  approved: boolean;
}

/**
 * set: guardada por esta carga · approved: aprobada por esta carga · unchanged: ya estaba igual ·
 * kept: había otro texto (una edición posterior) y se conserva · error: no se pudo guardar.
 */
export type XNoteLoadStatus =
  'set' | 'approved' | 'unchanged' | 'kept' | 'stale' | 'skipped' | 'error';

export interface LoadTarget {
  store: EditorialStore;
  catalog: CatalogRepository;
  now?: () => Date;
}

export type DateStatus = 'ready' | 'assigned' | 'review' | 'blocked';
export type ReserveStatus = 'prepared' | 'review' | 'blocked';

export interface StepError {
  code: string;
  message: string;
}

export interface DateReport {
  date: IsoDate;
  title: string;
  artist: string;
  workId: string;
  entryId?: string;
  status: DateStatus;
  pinned: boolean;
  linked: boolean;
  /** Veredicto del enlace de la sesión 05 cuando no está verificado. */
  linkVerdict?: string;
  dateBound?: IsoDate;
  published: boolean;
  pending: string[];
  /** Códigos que habría que aceptar para seguir. */
  review: string[];
  replayed: boolean;
  error?: StepError;
  /** Solo si el archivo de notas de X trae esta fecha. No cuenta para `complete`. */
  xNote?: { status: XNoteLoadStatus; error?: StepError };
}

export interface ReserveReport {
  key: string;
  title: string;
  artist: string;
  workId: string;
  entryId?: string;
  status: ReserveStatus;
  linked: boolean;
  linkVerdict?: string;
  review: string[];
  error?: StepError;
}

export interface LoadReport {
  run: string;
  write: boolean;
  catalog: { copied: number; identical: number; artists: number; xrefs: number };
  dates: DateReport[];
  reserves: ReserveReport[];
  /** Todas las fechas publicables y todas las reservas preparadas. */
  complete: boolean;
  notes: string[];
}

const BOUND_LINKS = new Set(['exacta', 'actualidad']);
const RUN = /^[A-Za-z0-9-]{1,40}$/;

const invalid = (message: string): never => {
  throw new EditorialError('INVALID', message);
};
const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : undefined);

/** Lee la programación aprobada (`editions` y `reserve`). */
export function parseSchedule(json: unknown): Schedule {
  const root = record(json);
  const editions = Array.isArray(root.editions) ? root.editions : [];
  if (editions.length === 0) invalid('El archivo no tiene ediciones');
  const parsed = editions.map((raw, i): ScheduleEdition => {
    const row = record(raw);
    const date = text(row.date) ?? '';
    const where = isIsoDate(date) ? date : `edición ${i + 1}`;
    const reason = record(row.reason);
    const notes = record(row.notes);
    const title = text(row.title);
    const artist = text(row.artist);
    const es = text(notes.es);
    const en = text(notes.en);
    const why = text(reason.es);
    if (!isIsoDate(date) || !title || !artist || !why || !es || !en) {
      invalid(`${where}: faltan fecha, título, artista, motivo o notas en los dos idiomas`);
    }
    if (row.pinned !== undefined && typeof row.pinned !== 'boolean') {
      invalid(`${where}: pinned debe ser verdadero o falso`);
    }
    return {
      date,
      title: title!,
      artist: artist!,
      dateLink: text(row.dateLink) ?? 'libre',
      pinned: row.pinned === true,
      reason: why!,
      notes: { es: es!, en: en! },
    };
  });
  const dates = parsed.map((e) => e.date);
  const repeated = dates.find((d, i) => dates.indexOf(d) !== i);
  if (repeated) invalid(`${repeated} aparece dos veces`);
  const period = record(root.period);
  const from = text(period.from);
  const to = text(period.to);
  if (from || to) {
    const outside = dates.find((d) => (from && d < from) || (to && d > to));
    if (outside) invalid(`${outside} está fuera del período declarado (${from} a ${to})`);
  }
  const reserves = (Array.isArray(root.reserve) ? root.reserve : []).map((raw, i) => {
    const row = record(raw);
    const title = text(row.title);
    const artist = text(row.artist);
    if (!title || !artist) invalid(`reserva-${i + 1}: faltan título o artista`);
    return { key: `reserva-${i + 1}`, title: title!, artist: artist! };
  });
  return { editions: parsed.sort((a, b) => a.date.localeCompare(b.date)), reserves };
}

/** Lee el archivo de notas de X: `{ "notes": { "AAAA-MM-DD": { "text", "approved"? } } }`. */
export function parseXNotes(json: unknown): Record<IsoDate, XNoteInput> {
  const notes = record(record(json).notes);
  const parsed: Record<IsoDate, XNoteInput> = {};
  for (const [date, raw] of Object.entries(notes)) {
    if (!isIsoDate(date)) invalid(`Notas de X: ${date} no es una fecha`);
    const row = record(raw);
    const value = text(row.text);
    if (!value) invalid(`Notas de X: ${date} no tiene texto`);
    if (row.approved !== undefined && typeof row.approved !== 'boolean') {
      invalid(`Notas de X: ${date} approved debe ser verdadero o falso`);
    }
    parsed[date] = { text: value!, approved: row.approved === true };
  }
  return parsed;
}

/** Comprueba que todo cuadre antes de escribir nada. */
function rowsFor(input: LoadInput) {
  if (!RUN.test(input.run)) invalid('--run admite letras, números y guiones (hasta 40)');
  const byKey = new Map(input.rows.map((r) => [r.key, r]));
  const wanted = [
    ...input.schedule.editions.map((e) => ({ key: e.date, ...e })),
    ...input.schedule.reserves,
  ];
  const rows = new Map<string, ImportRow>();
  for (const item of wanted) {
    const row = byKey.get(item.key);
    if (!row) invalid(`${item.key}: no está en la importación de la sesión 05`);
    if (row!.title !== item.title || row!.artist !== item.artist) {
      invalid(`${item.key}: la importación es de otra canción (${row!.title} — ${row!.artist})`);
    }
    rows.set(item.key, row!);
  }
  for (const key of Object.keys(input.accepted ?? {})) {
    if (!rows.has(key))
      invalid(`${key}: las revisiones aceptadas no corresponden a la programación`);
  }
  const dates = new Set(input.schedule.editions.map((e) => e.date));
  for (const date of Object.keys(input.xNotes ?? {})) {
    if (!dates.has(date)) invalid(`${date}: la nota de X no corresponde a la programación`);
  }
  return rows;
}

/** JSON con claves ordenadas: compara entidades venidas de archivos y de DynamoDB. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );

/** Copia al destino las obras de la carga, sus artistas y referencias, si faltan. */
async function copyCatalog(source: CatalogSnapshot, catalog: CatalogRepository, workIds: string[]) {
  const works = new Map(source.works.map((w) => [w.id, w]));
  const artists = new Map(source.artists.map((a) => [a.id, a]));
  for (let attempt = 0; ; attempt += 1) {
    const copy = { works: [] as Work[], artists: [] as Artist[], xrefs: [] as XrefWrite[] };
    const conflicts: string[] = [];
    let identical = 0;
    const artistIds = new Set<string>();
    for (const id of new Set(workIds)) {
      const work = works.get(id);
      const current = await catalog.getWork(id);
      if (!work) {
        if (!current) conflicts.push(`${id} no está en el catálogo de origen ni en el destino`);
        continue;
      }
      for (const a of [...work.artistIds, ...work.recordings.map((r) => r.artistId)])
        artistIds.add(a);
      if (!current) copy.works.push(work);
      // Una versión mayor es una corrección posterior en el destino: se respeta tal cual.
      else if (canonical(current) === canonical(work) || current.version > work.version)
        identical += 1;
      else conflicts.push(`${id} difiere en el destino`);
    }
    for (const id of artistIds) {
      const artist = artists.get(id);
      const current = await catalog.getArtist(id);
      if (!artist) {
        if (!current) conflicts.push(`artista ${id} no está en el origen ni en el destino`);
        continue;
      }
      if (!current) copy.artists.push(artist);
      else if (canonical(current) !== canonical(artist) && current.version <= artist.version)
        conflicts.push(`artista ${id} difiere en el destino`);
    }
    const copied = new Set(workIds);
    for (const [key, target] of Object.entries(source.xrefs)) {
      if (!copied.has(target)) continue;
      const current = await catalog.getXref(key);
      if (current === null) copy.xrefs.push({ key, target });
      else if (current !== target) conflicts.push(`referencia ${key} apunta a ${current}`);
    }
    if (conflicts.length > 0)
      invalid(`El catálogo del destino no coincide: ${conflicts.join('; ')}`);
    try {
      // Cada tanda es atómica; repetir la copia salta lo que ya llegó.
      const items: CatalogCommit[] = [
        ...copy.works.map((w) => ({ works: [w] })),
        ...copy.artists.map((a) => ({ artists: [a] })),
        ...copy.xrefs.map((x) => ({ xrefs: [x] })),
      ];
      for (let i = 0; i < items.length; i += 50) {
        const batch = items.slice(i, i + 50);
        await catalog.commit({
          copy: true,
          works: batch.flatMap((b) => b.works ?? []),
          artists: batch.flatMap((b) => b.artists ?? []),
          xrefs: batch.flatMap((b) => b.xrefs ?? []),
        });
      }
      return {
        copied: copy.works.length,
        identical,
        artists: copy.artists.length,
        xrefs: copy.xrefs.length,
      };
    } catch (error) {
      // Otra copia simultánea se adelantó: se vuelve a comparar.
      if (!(error instanceof CatalogConflictError) || attempt >= 2) throw error;
    }
  }
}

function prepare(target: LoadTarget, write: boolean) {
  if (write) return { store: target.store, catalog: target.catalog };
  const catalog = new OverlayCatalog(target.catalog);
  return { store: new OverlayEditorialStore(target.store, catalog), catalog };
}

/** Un error inesperado (red, límites de DynamoDB) bloquea ese paso; repetir la carga lo retoma. */
const stepError = (error: unknown): StepError =>
  error instanceof EditorialError
    ? { code: error.code, message: error.message }
    : { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error) };
const reviewCodes = (error: unknown) =>
  error instanceof EditorialError && error.code === 'REVIEW_REQUIRED'
    ? (error.evaluation?.review.map((r) => r.code) ?? [])
    : [];

export async function loadSchedule(
  target: LoadTarget,
  input: LoadInput,
  { write }: { write: boolean },
): Promise<LoadReport> {
  const rows = rowsFor(input);
  const { store, catalog } = prepare(target, write);
  const copied = await copyCatalog(
    input.source,
    catalog,
    [...rows.values()].map((r) => r.workId),
  );
  const firstActivation = !(await store.get(EDITORIAL_MARKER.pk, EDITORIAL_MARKER.date));
  const service = createEditorialService({
    store,
    catalog,
    ...(target.now && { now: target.now }),
  });
  const now = target.now ?? (() => new Date());
  const reason = `carga ${input.run}`;
  const command = (key: string, step: string): Command => ({
    requestId: `load_${input.run}_${key}_${step}`,
    reason,
  });

  /**
   * Un paso ya hecho por esta carga no se vuelve a pedir: aceptar después una revisión que
   * apareció más adelante cambia `accept`, y repetir el paso con otro contenido chocaría.
   */
  async function once(key: string, step: string, run: () => Promise<Outcome<unknown>>) {
    const requestId = `load_${input.run}_${key}_${step}`;
    const saved = await store.get('REQ', requestId);
    if (!saved) return run();
    const result = record(record(saved.data).result);
    return {
      warnings: [],
      ...result,
      data: result.data,
      requestId,
      dryRun: false,
      replayed: true,
    } as Outcome<unknown>;
  }

  /** Propone (o recupera la propuesta de esta carga) y aprueba la selección. */
  async function proposeAndApprove(
    key: string,
    row: ImportRow,
    content: Partial<Entry>,
    onProposed: (entry: Entry) => void = () => {},
  ) {
    const proposed = await service.propose(
      { workId: row.workId, recordingId: row.recordingId, ...content },
      command(key, 'propose'),
    );
    const entry = (await service.show(proposed.data.id)).entry;
    if (entry.state === 'rejected') {
      throw new EditorialError(
        'RULE_VIOLATION',
        `La carga ${input.run} ya se revirtió para ${key}: usar otro --run`,
      );
    }
    onProposed(entry);
    const accept = input.accepted?.[key] ?? [];
    const approved = await once(key, 'approve', () =>
      service.approve(entry.id, { accept }, command(key, 'approve')),
    );
    return { entry, outcomes: [proposed, approved] };
  }

  async function linkIfVerified(key: string, row: ImportRow, outcomes: Outcome<unknown>[]) {
    const link = input.links[row.recordingId];
    // Solo lo verificado: un enlace en revisión o sin resultado queda pendiente.
    if (link?.verdict !== 'verified' || !link.trackId)
      return { linked: false, verdict: link?.verdict ?? 'sin-dato' };
    const current = (await store.get('LINK', `spotify#${row.recordingId}`))?.data as
      { trackId?: string } | undefined;
    if (current?.trackId && current.trackId !== link.trackId) {
      // Un enlace distinto ya registrado es una decisión previa: la carga no lo pisa.
      throw new EditorialError(
        'RULE_VIOLATION',
        `${row.recordingId} ya tiene otro enlace de Spotify (${current.trackId}): revisarlo antes de cargar`,
      );
    }
    if (!current?.trackId) {
      outcomes.push(
        await once(key, 'link', () =>
          service.link(row.recordingId, link.trackId!, command(key, 'link')),
        ),
      );
    }
    return { linked: true, verdict: link.verdict };
  }

  /**
   * Paso aparte y tolerante: nunca bloquea la fecha. No pisa un texto distinto ya guardado
   * (una edición posterior) y solo aprueba lo que el archivo marca como aprobado.
   */
  async function loadXNote(date: IsoDate, entryId: string, wanted: XNoteInput) {
    try {
      const { entry } = await service.show(entryId);
      if (!entry.xNote) {
        await once(date, 'xnote', () =>
          service.setXNote(
            entryId,
            { text: wanted.text, ...(wanted.approved && { approve: true }) },
            command(date, 'xnote'),
          ),
        );
        return { status: wanted.approved ? 'approved' : 'set' } as const;
      }
      if (entry.xNote.text !== wanted.text.normalize('NFC').trim())
        return { status: 'kept' } as const;
      if (!wanted.approved) return { status: 'unchanged' } as const;
      const state = await service.xNoteState(entryId);
      if (state === 'approved') return { status: 'unchanged' } as const;
      // Una aprobación vencida (cambió el catálogo, la nota web o la fecha) no se renueva desde
      // el archivo: el `approved` del archivo no dice qué versión aprobó Mati.
      if (state === 'stale') return { status: 'stale' } as const;
      await once(date, 'xnote-approve', () =>
        service.setXNote(entryId, { approve: true }, command(date, 'xnote-approve')),
      );
      // Una respuesta repetida de una corrida anterior puede no haber aprobado nada ahora.
      return (await service.xNoteState(entryId)) === 'approved'
        ? ({ status: 'approved' } as const)
        : ({ status: 'stale' } as const);
    } catch (error) {
      return { status: 'error', error: stepError(error) } as const;
    }
  }

  const dates: DateReport[] = [];
  for (const edition of input.schedule.editions) {
    const row = rows.get(edition.date)!;
    const bound = BOUND_LINKS.has(edition.dateLink) ? edition.date : undefined;
    const report: DateReport = {
      date: edition.date,
      title: edition.title,
      artist: edition.artist,
      workId: row.workId,
      status: 'blocked',
      pinned: false,
      linked: false,
      ...(bound && { dateBound: bound }),
      linkVerdict: input.links[row.recordingId]?.verdict ?? 'sin-dato',
      published: false,
      pending: [],
      review: [],
      replayed: false,
    };
    const outcomes: Outcome<unknown>[] = [];
    try {
      const done = await proposeAndApprove(
        edition.date,
        row,
        { notes: edition.notes, rationale: edition.reason, ...(bound && { dateBound: bound }) },
        (entry) => (report.entryId = entry.id),
      );
      report.entryId = done.entry.id;
      outcomes.push(...done.outcomes);
      const link = await linkIfVerified(edition.date, row, outcomes);
      report.linked = link.linked;
      if (link.linked) delete report.linkVerdict;
      const accept = input.accepted?.[edition.date] ?? [];
      const before = (await store.get('DAY', edition.date))?.data as Day | undefined;
      if (before?.entryId !== done.entry.id && isPublicSomewhere(edition.date, now())) {
        // Cargarla la publicaría en el acto: lo decide Mati con las órdenes editoriales.
        throw new EditorialError(
          'ALREADY_VISIBLE',
          `${edition.date} ya es visible en algún huso: no se carga`,
        );
      }
      outcomes.push(
        await once(edition.date, 'assign', () =>
          service.assign(edition.date, done.entry.id, { accept }, command(edition.date, 'assign')),
        ),
      );
      if (edition.pinned) {
        outcomes.push(
          await once(edition.date, 'pin', () =>
            service.setPinned(edition.date, true, command(edition.date, 'pin'), {
              expectedEntryId: done.entry.id,
            }),
          ),
        );
      }
      const [day] = await service.calendar(edition.date, edition.date);
      if (day?.entryId !== done.entry.id) {
        throw new EditorialError(
          'RULE_VIOLATION',
          `${edition.date} la ocupa otra propuesta (${day?.entryId ?? 'ninguna'}): se conserva`,
        );
      }
      report.pinned = day?.pinned ?? false;
      report.published = day?.projected ?? false;
      const publication = outcomes
        .flatMap((o) => o.publication ?? [])
        .filter((p: Publication) => p.date === edition.date)
        .at(-1);
      report.pending = report.published ? [] : (publication?.pending ?? []);
      report.status = report.published ? 'ready' : 'assigned';
    } catch (error) {
      report.error = stepError(error);
      report.review = reviewCodes(error);
      report.status = report.review.length > 0 ? 'review' : 'blocked';
    }
    report.replayed = outcomes.length > 0 && outcomes.every((o) => o.replayed);
    const xNote = input.xNotes?.[edition.date];
    if (xNote)
      report.xNote = report.entryId
        ? await loadXNote(edition.date, report.entryId, xNote)
        : { status: 'skipped' };
    dates.push(report);
  }

  const reserves: ReserveReport[] = [];
  for (const reserve of input.schedule.reserves) {
    const row = rows.get(reserve.key)!;
    const report: ReserveReport = {
      key: reserve.key,
      title: reserve.title,
      artist: reserve.artist,
      workId: row.workId,
      status: 'blocked',
      linked: false,
      linkVerdict: input.links[row.recordingId]?.verdict ?? 'sin-dato',
      review: [],
    };
    try {
      // Las reservas no tienen notas aprobadas: quedan con la selección aprobada y sin fecha.
      const done = await proposeAndApprove(reserve.key, row, {
        rationale: `Reserva aprobada de la programación ${input.run}`,
      });
      report.entryId = done.entry.id;
      const link = await linkIfVerified(reserve.key, row, done.outcomes);
      report.linked = link.linked;
      if (link.linked) delete report.linkVerdict;
      report.status = 'prepared';
    } catch (error) {
      report.error = stepError(error);
      report.review = reviewCodes(error);
      report.status = report.review.length > 0 ? 'review' : 'blocked';
    }
    reserves.push(report);
  }

  const notes = [
    'Las reservas quedan aprobadas en su selección, sin fecha y sin notas: escribirlas y asignarlas es trabajo editorial posterior.',
  ];
  if (input.schedule.editions.some((e) => e.dateLink === '2027')) {
    notes.push(
      'Las ediciones con vínculo "2027" no atan sus notas a la fecha: mencionan el año, no el día.',
    );
  }
  if (firstActivation && dates.some((d) => d.status === 'ready' || d.status === 'assigned')) {
    notes.push(
      write
        ? 'Esta carga activó el modelo editorial en la tabla: las cargas antiguas (load-track de v1.2.0) quedan bloqueadas.'
        : 'Con --write, la primera asignación activará el modelo editorial y bloqueará las cargas antiguas (load-track de v1.2.0).',
    );
  }
  return {
    run: input.run,
    write,
    catalog: copied,
    dates,
    reserves,
    complete:
      dates.every((d) => d.status === 'ready') && reserves.every((r) => r.status === 'prepared'),
    notes,
  };
}

export type RollbackStatus = 'reverted' | 'absent' | 'visible' | 'other' | 'modified' | 'blocked';

export interface RollbackItem {
  key: string;
  entryId?: string;
  status: RollbackStatus;
  detail?: string;
  error?: StepError;
}

export interface RollbackReport {
  run: string;
  write: boolean;
  dates: (RollbackItem & { date: IsoDate })[];
  reserves: RollbackItem[];
  notes: string[];
}

/**
 * Deshace lo que hizo esta carga y nada más: solo propuestas creadas por ella, en fechas que
 * todavía ocupan, sin cambios posteriores y aún no visibles. Lo demás se informa y se conserva.
 */
export async function rollbackSchedule(
  target: LoadTarget,
  input: LoadInput,
  { write, reason }: { write: boolean; reason: string },
): Promise<RollbackReport> {
  rowsFor(input);
  if (!reason.trim()) invalid('La reversión necesita un motivo (--reason)');
  const { store, catalog } = prepare(target, write);
  const service = createEditorialService({
    store,
    catalog,
    ...(target.now && { now: target.now }),
  });
  const command = (key: string, step: string): Command => ({
    requestId: `rollback_${input.run}_${key}_${step}`,
    reason,
  });
  const done = async (requestId: string) => Boolean(await store.get('REQ', requestId));
  /** La propuesta que creó esta carga, según su orden guardada. */
  const createdBy = async (key: string) => {
    const saved = await store.get('REQ', `load_${input.run}_${key}_propose`);
    const result = record(record(record(saved).data).result);
    return text(record(result.data).id);
  };

  const dates: (RollbackItem & { date: IsoDate })[] = [];
  for (const edition of input.schedule.editions) {
    const { date } = edition;
    const item: RollbackItem & { date: IsoDate } = { key: date, date, status: 'absent' };
    dates.push(item);
    try {
      const entryId = await createdBy(date);
      if (!entryId) continue;
      item.entryId = entryId;
      const { entry } = await service.show(entryId);
      const dayItem = await store.get('DAY', date);
      const day = dayItem?.data as Day | undefined;
      if (entry.revision !== 1) {
        item.status = 'modified';
        item.detail = `la propuesta se revisó después de la carga (revisión ${entry.revision})`;
        continue;
      }
      if (day?.entryId !== entryId) {
        if (entry.date || day?.entryId) {
          item.status = 'other';
          item.detail = entry.date
            ? `la propuesta se movió a ${entry.date}`
            : `la fecha la ocupa otra propuesta (${day?.entryId})`;
          continue;
        }
        if (entry.state === 'rejected') continue;
        // Fuera de la fecha: o la carga nunca llegó a asignarla, o esta reversión ya la
        // pospuso, o la pospuso otra operación después de la carga (y entonces se conserva).
        const assigned = await done(`load_${input.run}_${date}_assign`);
        const postponed = await done(`rollback_${input.run}_${date}_postpone`);
        if (assigned && !postponed) {
          item.status = 'other';
          item.detail = 'la propuesta se pospuso después de la carga';
          continue;
        }
        await service.reject(entryId, command(date, 'reject'));
        item.status = 'reverted';
        continue;
      }
      if (day.pinned && !edition.pinned) {
        item.status = 'modified';
        item.detail = 'la fecha se fijó después de la carga';
        continue;
      }
      const [shown] = await service.calendar(date, date);
      if (shown?.visible && shown.projected) {
        item.status = 'visible';
        item.detail = 'ya es visible: no cambia de canción';
        continue;
      }
      // Primero se desfija: una interrupción nunca deja una fecha fijada y vacía.
      const expected = { expectedEntryId: entryId };
      if (day.pinned) await service.setPinned(date, false, command(date, 'unpin'), expected);
      await service.postpone(date, expected, command(date, 'postpone'));
      await service.reject(entryId, command(date, 'reject'));
      item.status = 'reverted';
    } catch (error) {
      item.status = 'blocked';
      item.error = stepError(error);
    }
  }

  const reserves: RollbackItem[] = [];
  for (const reserve of input.schedule.reserves) {
    const item: RollbackItem = { key: reserve.key, status: 'absent' };
    reserves.push(item);
    try {
      const entryId = await createdBy(reserve.key);
      if (!entryId) continue;
      item.entryId = entryId;
      const { entry } = await service.show(entryId);
      if (entry.state === 'rejected') continue;
      if (entry.revision !== 1) {
        item.status = 'modified';
        item.detail = `la propuesta se revisó después de la carga (revisión ${entry.revision})`;
      } else if (entry.date) {
        item.status = 'other';
        item.detail = `la reserva ya ocupa ${entry.date}`;
      } else {
        await service.reject(entryId, command(reserve.key, 'reject'));
        item.status = 'reverted';
      }
    } catch (error) {
      item.status = 'blocked';
      item.error = stepError(error);
    }
  }

  return {
    run: input.run,
    write,
    dates,
    reserves,
    notes: [
      'La reversión no desactiva el modelo editorial: si la carga lo activó, las cargas antiguas (load-track de v1.2.0) siguen bloqueadas en esta tabla.',
      'Se conservan los enlaces registrados, las obras copiadas al catálogo y el historial de eventos.',
      `Para volver a cargar, usar otro --run: los pasos de "${input.run}" ya están registrados.`,
    ],
  };
}

const linkNote = (item: { linked: boolean; linkVerdict?: string | undefined }) =>
  item.linked
    ? undefined
    : item.linkVerdict === 'verified'
      ? 'enlace verificado, sin registrar todavía'
      : `sin enlace (${item.linkVerdict ?? 'sin-dato'})`;
const problem = (item: { review: string[]; error?: StepError | undefined }) =>
  item.review.length > 0
    ? `revisión obligatoria, aceptar solo tras revisarla: ${item.review.join(', ')}`
    : item.error && `${item.error.code}: ${item.error.message}`;

const X_NOTE_LABEL: Record<XNoteLoadStatus, string> = {
  set: 'nota de X guardada sin aprobar',
  approved: 'nota de X aprobada',
  unchanged: 'nota de X sin cambios',
  kept: 'nota de X distinta ya guardada, se conserva',
  stale: 'nota de X sin aprobación vigente: revisarla y aprobarla a mano',
  skipped: 'nota de X sin cargar: la edición no se pudo proponer',
  error: 'nota de X no guardada',
};
const xNoteNote = (d: DateReport) =>
  d.xNote &&
  `${X_NOTE_LABEL[d.xNote.status]}${d.xNote.error ? ` (${d.xNote.error.code}: ${d.xNote.error.message})` : ''}`;

const STATUS_LABEL: Record<DateStatus | ReserveStatus | RollbackStatus, string> = {
  ready: 'lista y en la proyección',
  assigned: 'asignada, fuera de la proyección',
  review: 'revisión pendiente',
  blocked: 'bloqueada',
  prepared: 'preparada',
  reverted: 'revertida',
  absent: 'sin cambios de esta carga',
  visible: 'visible, se conserva',
  other: 'cambiada por otra operación, se conserva',
  modified: 'modificada después de la carga, se conserva',
};

export function renderLoadReport(report: LoadReport): string {
  const lines = [
    `Carga ${report.run} · ${report.write ? 'escrita' : 'dry-run: nada guardado (agregar --write)'}`,
    `Catálogo: ${report.catalog.copied} obras copiadas, ${report.catalog.identical} ya iguales, ${report.catalog.artists} artistas, ${report.catalog.xrefs} referencias`,
    report.complete ? 'Carga completa.' : 'Carga incompleta: hay fechas o reservas pendientes.',
    '',
  ];
  for (const d of report.dates) {
    const extras = [
      d.pinned && 'fijada',
      d.dateBound && `notas atadas a ${d.dateBound}`,
      linkNote(d),
      d.replayed && 'repetida',
      d.pending.length > 0 && `pendiente: ${d.pending.join(', ')}`,
      problem(d),
      xNoteNote(d),
    ].filter(Boolean);
    lines.push(
      `${d.date} · ${d.title} — ${d.artist}: ${STATUS_LABEL[d.status]}${extras.length ? ` (${extras.join('; ')})` : ''}`,
    );
  }
  for (const r of report.reserves) {
    const extras = [linkNote(r), problem(r)].filter(Boolean);
    lines.push(
      `${r.key} · ${r.title} — ${r.artist}: ${STATUS_LABEL[r.status]}${extras.length ? ` (${extras.join('; ')})` : ''}`,
    );
  }
  lines.push('', ...report.notes);
  return lines.join('\n');
}

export function renderRollbackReport(report: RollbackReport): string {
  const line = (item: RollbackItem) =>
    `${item.key}: ${STATUS_LABEL[item.status]}${item.detail ? ` (${item.detail})` : ''}${item.error ? ` (${item.error.code}: ${item.error.message})` : ''}`;
  return [
    `Reversión de ${report.run} · ${report.write ? 'escrita' : 'dry-run: nada guardado (agregar --write)'}`,
    '',
    ...report.dates.map(line),
    ...report.reserves.map(line),
    '',
    ...report.notes,
  ].join('\n');
}

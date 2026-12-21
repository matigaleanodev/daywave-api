/**
 * Curador autónomo: mantiene la ventana de 30 días de programación y siete respaldos sin que Mati
 * apruebe nada. Reutiliza la selección, la redacción y el motor de reglas del curador en sombra;
 * lo que cumple las reglas se da de alta, se aprueba, se identifica y se asigna con el actor
 * `system`. Respeta lo que ya existe: no toca fechas con edición, fijadas, protegidas ni visibles.
 *
 * Es idempotente y recuperable: cada orden lleva un `requestId` derivado de la fecha y la obra, y
 * lo que falte se retoma en el próximo tick. Los logs llevan fechas y recuentos, nunca títulos.
 */
import { createHash } from 'node:crypto';
import type { CatalogRepository } from '../catalog/repository.ts';
import type { Resolver } from '../catalog/resolve.ts';
import { createCatalogService } from '../catalog/service.ts';
import { createBankService, BANK_SIZE } from '../editorial/bank.ts';
import { playbackQueryFor } from '../editorial/availability.ts';
import { firstOpenDate } from '../editorial/contingency.ts';
import { EditorialError, type EditorialService } from '../editorial/service.ts';
import type { EditorialStore } from '../editorial/store.ts';
import { RULES_VERSION } from '../editorial/types.ts';
import { protectionStatus } from '../editorial/weekly-close.ts';
import type { TickContext, TickStepResult } from '../editorial/tick.ts';
import type { EphemerisRepository } from '../ephemeris/repository.ts';
import type { PlaybackResolver } from '../links/playback.ts';
import { addDays, type IsoDate } from '../shared/dates.ts';
import { hasTimeFor } from '../editorial/tick.ts';
import { buildCuratorContext } from './context.ts';
import { DEFAULT_GUIDE } from './default-guide.ts';
import { activeGuide, draftGuide, type GuideSnapshot } from './guide.ts';
import { guardedModel, type CuratorModel } from './model.ts';
import { createNoteStage } from './notes/stage.ts';
import { readOnlyCatalog, readOnlyStore } from './read-only.ts';
import { proposeDate, type NoteStage, type Selector, type StageEnv } from './run.ts';
import { RESOLVED_IN_REHEARSAL } from './selection/select.ts';
import { createSelector } from './selection/stage.ts';
import { PROMPT_VERSION, type ShadowProposal } from './types.ts';

/** Ventana programada y colchón: cada ejecución semanal deja al menos 30 días por delante. */
export const WINDOW_DAYS = 30;
export const HORIZON_DAYS = 37;
/** Con un hueco dentro de este plazo el curador no espera a su ejecución semanal. */
export const URGENT_DAYS = 14;
export const WEEKLY_MS = 7 * 86_400_000;
export const RETRY_MS = 6 * 3_600_000;
/** Una fecha por tick: el modelo y las fuentes necesitan tiempo; hay un tick por hora. */
export const MAX_DATES_PER_TICK = 1;
/** Tiempo mínimo que debe quedar para empezar una tanda (selección, notas, fuentes y enlace). */
export const BATCH_MIN_MS = 120_000;

export const STATE_KEY = { pk: 'JOB', date: 'CURATOR#state' } as const;
const ACTOR = 'system' as const;

export interface CuratorState {
  lastCompleteAt?: string;
  /** Último intento por ranura (`<fecha>` o `bank`), para no repetir un fallo en cada tick. */
  attempts: Record<string, string>;
}

export interface AutopilotDeps {
  store: EditorialStore;
  catalog: CatalogRepository;
  ephemerides: EphemerisRepository;
  service: EditorialService;
  /** Se crea al primer uso: un tick sin trabajo no toca Parameter Store ni OpenAI. */
  model: () => Promise<CuratorModel>;
  resolve: Resolver;
  playback: PlaybackResolver;
  publicationStart?: IsoDate;
  /** Para pruebas: etapas de selección y redacción simuladas. */
  stages?: { selector: Selector; notes: NoteStage };
}

/**
 * Lo que el curador aprueba solo: propuesta que cumple las reglas, con notas verificadas y sin dudas.
 * Una obra nueva (resuelta solo en el ensayo) cuenta: se da de alta y el motor la vuelve a evaluar.
 */
export function promotable({ status, candidate, notes, validation, verification }: ShadowProposal) {
  if (status === 'proposed') return Boolean(candidate && notes);
  if (status !== 'needs-review' || !candidate || !notes || !validation || !verification)
    return false;
  return (
    validation.blocking.length === 0 &&
    validation.review.length === 0 &&
    verification.status === 'verified' &&
    !candidate.unfamiliar &&
    candidate.rationale.recognition.length > 0 &&
    candidate.rationale.uncertainty.every((u) => u === RESOLVED_IN_REHEARSAL) &&
    notes.es.trim() !== '' &&
    notes.en.trim() !== ''
  );
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 10);
const codeOf = (error: unknown) =>
  error instanceof EditorialError ? error.code : error instanceof Error ? error.name : 'Error';

async function readState(store: EditorialStore) {
  const item = await store.get(STATE_KEY.pk, STATE_KEY.date);
  const data = (item?.data as CuratorState | undefined) ?? { attempts: {} };
  return { data: { ...data, attempts: { ...data.attempts } }, version: item?.version ?? 0 };
}

async function writeState(store: EditorialStore, state: CuratorState, version: number) {
  await store.transact([
    {
      type: 'put',
      item: { ...STATE_KEY, version: version + 1, data: state },
      expect: version === 0 ? 'absent' : version,
    },
  ]);
}

async function currentGuide(store: EditorialStore): Promise<GuideSnapshot> {
  return (await activeGuide(store)) ?? draftGuide(DEFAULT_GUIDE);
}

/** Resolutor con memoria: lo resuelto al elegir se reutiliza al dar de alta la obra. */
function memoized(resolve: Resolver, ctx: TickContext): Resolver {
  const cache = new Map<string, ReturnType<Resolver>>();
  return (input) => {
    const key = `${input.title}|${input.artist}`;
    const hit = cache.get(key);
    if (hit) return hit;
    if (ctx.budget.remainingMs() < 45_000) return Promise.reject(new Error('sin tiempo'));
    const pending = resolve(input);
    cache.set(key, pending);
    pending.catch(() => cache.delete(key));
    return pending;
  };
}

interface Counts {
  gaps: number;
  filled: number;
  backups: number;
  rejected: number;
  failed: number;
  calls: number;
}

export async function runAutopilot(deps: AutopilotDeps, ctx: TickContext): Promise<TickStepResult> {
  const { store, catalog, service } = deps;
  const publicationStart = deps.publicationStart ?? '2027-01-01';
  const counts: Counts = { gaps: 0, filled: 0, backups: 0, rejected: 0, failed: 0, calls: 0 };
  const from = firstOpenDate(ctx.now, publicationStart);
  const to = addDays(from, HORIZON_DAYS - 1);
  const { protectedThrough } = await protectionStatus({ store, now: ctx.now });
  const { dates } = await service.assessWindow({ from, to, protectedThrough });
  const gaps = dates
    .filter((d) => d.status === 'gap' && !d.protected && !d.visible && !d.pinned)
    .map((d) => d.date);
  counts.gaps = gaps.length;

  const { data: state, version } = await readState(store);
  const now = ctx.now.getTime();
  const due = (slot: string) =>
    now - Date.parse(state.attempts[slot] ?? '') >= RETRY_MS || !state.attempts[slot];
  const weekly = !state.lastCompleteAt || now - Date.parse(state.lastCompleteAt) >= WEEKLY_MS;
  const urgent = gaps.some((d) => d <= addDays(from, URGENT_DAYS - 1));
  const bank = await createBankService({ store, catalog, now: () => ctx.now }).bank();
  const wantBackups = bank.missing > 0 && due('bank');
  const todo = gaps.filter((d) => (weekly || urgent) && due(d)).slice(0, MAX_DATES_PER_TICK);

  if (gaps.length === 0 && weekly) state.lastCompleteAt = ctx.now.toISOString();
  if (todo.length === 0 && !wantBackups) {
    if (state.lastCompleteAt === ctx.now.toISOString()) await writeState(store, state, version);
    return { status: 'ok', counts: { ...counts } };
  }
  if (!hasTimeFor(ctx.budget, BATCH_MIN_MS, 'curator batch')) {
    return { status: 'partial', counts: { ...counts }, more: true };
  }

  const model = guardedModel(await deps.model());
  const guide = await currentGuide(store);
  const resolve = memoized(deps.resolve, ctx);
  const selector = deps.stages?.selector ?? createSelector({ resolve, now: () => ctx.now });
  const notes = deps.stages?.notes ?? createNoteStage();
  const reader = readOnlyStore(store);
  const readCatalog = readOnlyCatalog(catalog);
  const versions = {
    rules: RULES_VERSION,
    guide: guide.version,
    prompt: PROMPT_VERSION,
    model: model.id,
  };

  async function propose(slotDates: IsoDate[], { ephemerides }: { ephemerides: boolean }) {
    const base = await buildCuratorContext(
      { reader, catalog: readCatalog, ephemerides: deps.ephemerides },
      { from: slotDates[0] as IsoDate, to: slotDates[0] as IsoDate, guide, now: ctx.now },
    );
    // El contexto se arma alrededor de la primera fecha; las pedidas son las que faltan.
    const context = { ...base, targetDates: slotDates, ...(!ephemerides && { ephemerides: [] }) };
    const env: StageEnv = { model, context, versions, catalog: readCatalog, reader };
    const proposals: ShadowProposal[] = [];
    for (const date of slotDates) {
      proposals.push(
        await proposeDate({ reader, selector, notes }, env, date, proposals, `cur-${date}`),
      );
    }
    return proposals;
  }

  async function promote(proposal: ShadowProposal, date: IsoDate | null) {
    const { candidate, notes: draft } = proposal;
    if (!promotable(proposal) || !candidate || !draft) {
      counts.rejected += 1;
      return false;
    }
    const slot = date ?? proposal.date;
    const request = `cur-${slot}-${sha(`${candidate.title}|${candidate.artist}`)}`;
    const reason = 'curador autónomo';
    const catalogService = createCatalogService(catalog);
    let work = candidate.workId ? await catalog.getWork(candidate.workId) : null;
    if (!work || work.mergedInto) {
      work = await catalogService.findByTitleAndArtist(candidate.title, candidate.artist);
    }
    if (!work) {
      await service.createWork(
        { title: candidate.title, artist: candidate.artist },
        { actor: ACTOR, requestId: `${request}-work`, reason: `${reason}: alta de obra nueva` },
        resolve,
      );
      work = await catalogService.findByTitleAndArtist(candidate.title, candidate.artist);
    }
    if (!work || work.mergedInto) throw new Error('la obra no quedó en el catálogo');
    const recordingId = work.recordings.some((r) => r.id === candidate.recordingId)
      ? candidate.recordingId
      : undefined;
    const { data: entry } = await service.propose(
      {
        workId: work.id,
        ...(recordingId && { recordingId }),
        notes: { es: draft.es, en: draft.en },
        rationale: candidate.rationale.artistic.slice(0, 1_000),
        ...(draft.dateBound && { dateBound: draft.dateBound }),
      },
      { actor: ACTOR, requestId: request, reason },
    );
    await service.approve(entry.id, {}, { actor: ACTOR, requestId: `${request}-ok`, reason });
    const query = await playbackQueryFor(catalog, work.id, entry.recordingId, undefined);
    if (!query) throw new Error('sin datos para identificar la grabación');
    const resolution = await deps.playback.resolve(query, {
      beforeRequest: () => ctx.budget.ensure(10_000, 'curator playback'),
    });
    // La identificación solo se registra si la reproducción está disponible: nada de Spotify se guarda.
    if (resolution.kind !== 'available') {
      counts.rejected += 1;
      return false;
    }
    await service.link(
      entry.recordingId,
      { identification: 'verified' },
      { actor: ACTOR, requestId: `${request}-link`, reason },
    );
    if (date) {
      await service.assign(
        date,
        entry.id,
        {
          expectedEntryId: null,
          ...(candidate.ephemerisId && { ephemerisId: candidate.ephemerisId }),
        },
        { actor: ACTOR, requestId: `${request}-assign`, reason },
      );
    }
    return true;
  }

  async function settle(proposals: ShadowProposal[], targets: (IsoDate | null)[]) {
    for (const [index, proposal] of proposals.entries()) {
      try {
        if (await promote(proposal, targets[index] ?? null)) {
          if (targets[index]) counts.filled += 1;
          else counts.backups += 1;
        }
      } catch (error) {
        counts.failed += 1;
        ctx.log('curator.promote-failed', { date: proposal.date, error: codeOf(error) });
      }
    }
  }

  try {
    if (todo.length > 0) {
      for (const date of todo) state.attempts[date] = ctx.now.toISOString();
      await settle(await propose(todo, { ephemerides: true }), todo);
    }
    if (wantBackups && hasTimeFor(ctx.budget, BATCH_MIN_MS, 'curator backups')) {
      const count = Math.min(bank.missing, BANK_SIZE, MAX_DATES_PER_TICK);
      const start = addDays(to, 1);
      const slots = Array.from({ length: count }, (_, i) => addDays(start, i));
      state.attempts.bank = ctx.now.toISOString();
      await settle(
        await propose(slots, { ephemerides: false }),
        slots.map(() => null),
      );
    }
  } finally {
    counts.calls = model.usage().calls;
    await writeState(store, state, version).catch((error: unknown) =>
      ctx.log('curator.state-failed', { error: codeOf(error) }),
    );
  }
  const more = gaps.length > counts.filled;
  ctx.log('curator.done', { ...counts });
  return { status: more ? 'partial' : 'ok', counts: { ...counts }, ...(more && { more }) };
}

import { describe, expect, it } from 'vitest';
import { createAlertService } from '../../src/editorial/alerts.ts';
import { createAvailabilityStep, createBankStep } from '../../src/editorial/bank-steps.ts';
import { BANK_KEY, BANK_SIZE, createBankService, type BankData } from '../../src/editorial/bank.ts';
import { EditorialError } from '../../src/editorial/service.ts';
import type { EditorialStore } from '../../src/editorial/store.ts';
import { createTimeBudget } from '../../src/shared/time-budget.ts';
import type { EditorialEvent, Entry } from '../../src/editorial/types.ts';
import { NOTES, work, world } from '../support/editorial.ts';
import {
  ambiguous,
  expectNoSpotify,
  failure,
  fakeResolver,
  putLink,
  setAvailability,
} from './support/playback.ts';

const works = (count: number) => Array.from({ length: count }, (_, i) => work(i + 1));

function setup(count = 10, extra: Parameters<typeof work>[] = []) {
  const w = world([...works(count), ...extra.map((args) => work(...args))]);
  let ids = 0;
  const bank = createBankService({
    store: w.store,
    catalog: w.catalog,
    now: () => w.clock.now,
    newId: () => `b${(ids += 1)}`,
  });
  /** Como las reservas de enero: selección aprobada, sin notas y sin fecha. */
  async function reserve(n: number) {
    const { data } = await w.service.propose({ workId: `wrk_${n}` });
    await w.service.approve(data.id);
    return data.id;
  }
  const entry = async (id: string) => (await w.store.get('ENTRY', id))?.data as Entry;
  const bankData = async () => (await w.store.get(BANK_KEY.pk, BANK_KEY.date))?.data as BankData;
  const events = async (action: string) =>
    (await w.store.list('EVENT#2026'))
      .map((i) => i.data as EditorialEvent)
      .filter((e) => e.action === action);
  return { ...w, bank, reserve, entry, bankData, events };
}

const fail = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof EditorialError) return error.code;
    throw error;
  }
  throw new Error('No falló');
};

describe('banco de reservas', () => {
  it('conserva las reservas fijadas por Mati, en su orden y sin tocar su selección', async () => {
    const w = setup();
    const reserves = [];
    for (let n = 1; n <= 7; n += 1) reserves.push(await w.reserve(n));
    const ordered = [...reserves].reverse();
    const before = await Promise.all(ordered.map(w.entry));
    const { data } = await w.bank.setBank(ordered, { reason: 'reservas de enero' });
    expect(data.entryIds).toEqual(ordered);
    expect(data.missing).toBe(0);
    expect(data.members.every((m) => !m.ready && m.needs.includes('notas'))).toBe(true);

    const { data: refresh } = await w.bank.refresh();
    expect(refresh).toMatchObject({ removed: [], added: [], missing: 0 });
    expect((await w.bankData()).entryIds).toEqual(ordered);
    expect(await Promise.all(ordered.map(w.entry))).toEqual(before);
  });

  it('audita reordenamientos y conserva el resultado al repetir una versión ya escrita', async () => {
    const w = setup(2);
    const a = await w.reserve(1);
    const b = await w.reserve(2);
    const initial = await w.bank.setBank([a, b], { reason: 'inicio' }, 0);
    const principal = 'arn:aws:sts::123456789012:assumed-role/editorial/operador';
    const command = { requestId: 'bank-reorder', reason: 'prioridad editorial', principal };

    const first = await w.bank.setBank([b, a], command, initial.data.version);
    expect(await w.events('bank-set')).toContainEqual(
      expect.objectContaining({
        id: first.eventId,
        principal,
        reason: command.reason,
        before: { entryIds: [a, b] },
        after: { entryIds: [b, a] },
      }),
    );
    await expect(
      w.bank.setBank([a], { reason: 'cambio atrasado' }, initial.data.version),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await w.bank.setBank([a], { reason: 'otro cambio' }, first.data.version);

    const replayed = await w.bank.setBank([b, a], command, initial.data.version);
    expect(replayed).toEqual({ ...first, replayed: true });
    expect((await w.bank.bank()).entryIds).toEqual([a]);
  });

  it('repone solo con aprobadas elegibles, de la aprobada hace más a la más reciente', async () => {
    const w = setup();
    const first = await w.approved(1);
    await w.service.propose({ workId: 'wrk_2', notes: NOTES }); // pendiente: nunca entra
    w.clock.now = new Date(w.clock.now.getTime() + 60_000);
    const second = await w.approved(3);
    const { data } = await w.bank.refresh();
    expect(data.added.map((a) => a.entryId)).toEqual([first, second]);
    expect(data.missing).toBe(BANK_SIZE - 2);
    expect((await w.bank.bank()).members.map((m) => m.ready)).toEqual([true, true]);
    expect((await w.events('bank-added')).map((e) => e.reason)).toEqual([
      expect.stringMatching(/^reposición: aprobada el 2026-12-12$/),
      expect.stringMatching(/^reposición: aprobada el 2026-12-12$/),
    ]);
  });

  it('si no alcanza no relaja reglas: queda corto y avisa', async () => {
    const w = setup(3, [[4, { genre: 'review' }]]);
    await w.approved(1);
    const review = await w.service.propose({ workId: 'wrk_4', notes: NOTES });
    expect(review.data.state).toBe('review');
    const { data, warnings } = await w.bank.refresh();
    expect(data.entryIds).toHaveLength(1);
    expect(data.missing).toBe(6);
    expect(warnings).toEqual([expect.stringContaining('1 de 7')]);
    expect(w.bank.incidentsOf(data)).toEqual([
      { kind: 'bank-short', key: 'bank-short', level: 'decision', missing: 6, size: 7 },
    ]);
    expect((await w.entry(review.data.id)).selection).toBeUndefined();
  });

  it('registra lo que la contingencia sacó del banco y repone', async () => {
    const w = setup();
    const ids = [];
    for (let n = 1; n <= 4; n += 1) ids.push(await w.approved(n));
    await w.bank.setBank(ids.slice(0, 3));
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'ya no va' });
    await w.service.assign('2027-01-06', ids[1]!);
    // La contingencia asigna la tercera y la saca del banco en la misma transacción.
    await w.service.assign('2027-01-08', ids[2]!);
    const current = await w.store.get(BANK_KEY.pk, BANK_KEY.date);
    await w.store.transact([
      {
        type: 'put',
        item: {
          ...current!,
          version: (current!.version ?? 0) + 1,
          data: { ...(current!.data as BankData), entryIds: [] },
        },
        expect: current!.version ?? 0,
      },
    ]);
    const { data } = await w.bank.refresh({ requestId: 'tick-1-bank' });
    expect(data.removed).toEqual([
      { entryId: ids[0], reason: 'quitada-del-banco' },
      { entryId: ids[1], reason: 'usada:2027-01-06' },
      { entryId: ids[2], reason: 'usada:2027-01-08' },
    ]);
    expect(data.added.map((a) => a.entryId)).toEqual([ids[3]]);
    expect((await w.bankData()).meta).toEqual({ [ids[3]!]: expect.any(Object) });
  });

  it('retira lo que dejó de ser elegible mientras estaba en el banco', async () => {
    const w = setup();
    const ids = [];
    for (let n = 1; n <= 3; n += 1) ids.push(await w.approved(n));
    await w.bank.setBank(ids);
    await w.service.setVeto('artist', 'art_1', true, { reason: 'no' });
    await w.service.assign('2027-01-06', ids[1]!);
    expect((await w.bank.bank()).members.map((m) => m.problem)).toEqual([
      'veto',
      'usada:2027-01-06',
      undefined,
    ]);
    const { data } = await w.bank.refresh();
    expect(data.removed).toEqual([
      { entryId: ids[0], reason: 'veto' },
      { entryId: ids[1], reason: 'usada:2027-01-06' },
    ]);
    expect(data.entryIds).toEqual([ids[2]]);
  });

  it('no repite obra ni admite enlaces confirmados como no disponibles', async () => {
    const w = setup(3);
    const a = await w.approved(1);
    const { data: twin } = await w.service.propose({
      workId: 'wrk_1',
      recordingId: 'rec_1b',
      notes: NOTES,
    });
    await w.service.approve(twin.id);
    const b = await w.approved(2);
    await setAvailability(w.store, 'rec_2', 'unavailable');
    expect(await fail(w.bank.setBank([a, twin.id]))).toBe('RULE_VIOLATION');
    expect(await fail(w.bank.setBank([b]))).toBe('RULE_VIOLATION');
    const { data } = await w.bank.refresh();
    expect(data.entryIds).toEqual([a]);
  });

  it('fijar el banco es de Mati, valida la lista y es idempotente', async () => {
    const w = setup();
    const a = await w.approved(1);
    const pending = (await w.service.propose({ workId: 'wrk_2', notes: NOTES })).data.id;
    expect(await fail(w.bank.setBank([a], { actor: 'system' }))).toBe('RULE_VIOLATION');
    expect(await fail(w.bank.setBank([a, a]))).toBe('INVALID');
    expect(await fail(w.bank.setBank([pending]))).toBe('RULE_VIOLATION');
    expect(await fail(w.bank.setBank(works(8).map((x) => x.id)))).toBe('INVALID');
    const once = await w.bank.setBank([a], { requestId: 'fijar-1' });
    const twice = await w.bank.setBank([a], { requestId: 'fijar-1' });
    expect(twice.replayed).toBe(true);
    expect(twice.data.entryIds).toEqual(once.data.entryIds);
    expect(await fail(w.bank.setBank([], { requestId: 'fijar-1' }))).toBe('REQUEST_REUSED');
    const dry = await w.bank.setBank([], { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect((await w.bankData()).entryIds).toEqual([a]);
    expect((await w.events('bank-added')).map((e) => e.entryId)).toEqual([a]);
  });

  it('ensaya las reservas para una fecha con las reglas de asignar, sin escribir', async () => {
    const w = setup();
    const ready = await w.approved(1);
    const noNotes = await w.reserve(2);
    const sameArtist = await w.approved(3);
    await w.bank.setBank([noNotes, ready, sameArtist]);
    const other = await w.approved(4);
    await w.service.assign('2027-01-05', other);
    const days = await w.store.list('DAY');
    const result = await w.bank.candidatesFor('2027-01-06', { service: w.service });
    expect(result.map((r) => [r.entryId, r.ok])).toEqual([
      [noNotes, false],
      [ready, true],
      [sameArtist, true],
    ]);
    expect(await w.store.list('DAY')).toEqual(days);
  });
});

describe('pasos del tick', () => {
  function context(store: EditorialStore, now: Date, remainingMs = 60_000) {
    const logs: string[] = [];
    const alerts = createAlertService({ store, now: () => now });
    return {
      logs,
      alerts,
      ctx: {
        now,
        tickId: 'tick-2027010210',
        budget: createTimeBudget({ deadlineMs: remainingMs, reserveMs: 0, now: () => 0 }),
        alerts,
        log: (event: string) => void logs.push(event),
      },
    };
  }

  it('el paso del banco repone después de la contingencia y avisa si queda corto', async () => {
    const w = setup();
    await w.approved(1);
    const step = createBankStep({ store: w.store, catalog: w.catalog });
    expect(step).toMatchObject({ name: 'bank', requires: ['contingency'] });
    const { ctx, alerts } = context(w.store, w.clock.now);
    expect(await step.run(ctx)).toEqual({
      status: 'ok',
      counts: { removed: 0, added: 1, missing: 6 },
    });
    expect(await alerts.list()).toEqual([
      expect.objectContaining({
        key: 'bank-short',
        level: 'decision',
        detail: { missing: 6, size: 7 },
      }),
    ]);
    // El mismo tick no repite la reposición.
    expect((await step.run(ctx)).counts).toEqual({ removed: 0, added: 1, missing: 6 });
    expect(await w.store.get('REQ', 'tick-2027010210-bank')).not.toBeNull();
  });

  it('el paso de disponibilidad avisa la ambigüedad y el rechazo de credenciales, y los cierra', async () => {
    const w = setup(3);
    const a = await w.approved(1, { link: false });
    const b = await w.approved(2, { link: false });
    await putLink(w.store, 'rec_1');
    await putLink(w.store, 'rec_2');
    await w.service.assign('2027-01-04', a);
    await w.service.assign('2027-01-05', b);
    const resolver = fakeResolver({ queue: [ambiguous, failure('auth')] });
    const step = createAvailabilityStep({ store: w.store, catalog: w.catalog, resolver });
    const { ctx, alerts } = context(w.store, new Date('2027-01-02T10:30:00Z'));
    expect((await step.run(ctx)).counts).toMatchObject({ ambiguous: 1, failures: 1 });
    expect(await alerts.list()).toEqual([
      expect.objectContaining({
        key: 'link-ambiguous#2027-01-04',
        level: 'decision',
        date: '2027-01-04',
        detail: expect.objectContaining({ status: 'ambiguous', entryId: a }) as unknown,
      }),
      expect.objectContaining({
        key: 'link-check-failed#auth',
        level: 'operational',
        detail: expect.objectContaining({ reason: 'auth', dates: 1 }) as unknown,
      }),
    ]);
    expectNoSpotify(await alerts.list());
    const later = context(w.store, new Date('2027-01-02T11:30:00Z'));
    // 01-04 ya concluyó (ambigua) en su control; 01-05 reintenta y ahora responde.
    await step.run(later.ctx);
    expect((await later.alerts.list()).map((x) => x.key)).toEqual(['link-ambiguous#2027-01-04']);
  });

  it('el paso de disponibilidad avisa, corta con el 429 y no empieza sin tiempo', async () => {
    const w = setup(3);
    const a = await w.approved(1, { link: false });
    const b = await w.approved(2, { link: false });
    await putLink(w.store, 'rec_1');
    await putLink(w.store, 'rec_2');
    await w.service.assign('2027-01-04', a);
    await w.service.assign('2027-01-05', b);
    const limited = () => failure('rate-limited', 3_600_000);
    const resolver = fakeResolver({ queue: [limited(), limited()] });
    const step = createAvailabilityStep({ store: w.store, catalog: w.catalog, resolver });

    const short = context(w.store, new Date('2027-01-02T10:30:00Z'), 5_000);
    expect(await step.run(short.ctx)).toMatchObject({
      status: 'partial',
      counts: { requests: 0, pending: 2 },
    });
    expect(resolver.calls).toEqual([]);

    const { ctx, logs, alerts } = context(w.store, new Date('2027-01-02T10:30:00Z'));
    expect(await step.run(ctx)).toEqual({
      status: 'partial',
      more: true,
      counts: {
        checked: 1,
        requests: 1,
        pending: 1,
        unavailable: 0,
        ambiguous: 0,
        failures: 1,
      },
    });
    expect(logs).toEqual(['spotify-blocked']);
    expect(await alerts.list()).toEqual([]);

    // Sin poder comprobar a menos de un día: lo decide Mati.
    const late = context(w.store, new Date('2027-01-03T00:00:00Z'));
    for (let i = 0; i < 2; i += 1) {
      const link = (await w.store.get('LINK', 'spotify#rec_1'))!;
      const data = link.data as { availability: { attempts: number } };
      await w.store.transact([
        {
          type: 'put',
          item: {
            ...link,
            version: (link.version ?? 0) + 1,
            data: {
              ...data,
              availability: { ...data.availability, attempts: data.availability.attempts + 1 },
            },
          },
          expect: link.version ?? 0,
        },
      ]);
    }
    await step.run(late.ctx);
    expect(await late.alerts.list()).toEqual([
      expect.objectContaining({
        key: 'link-unavailable#2027-01-04',
        level: 'decision',
        date: '2027-01-04',
      }),
    ]);
  });
});

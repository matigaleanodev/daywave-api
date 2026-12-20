import { describe, expect, it } from 'vitest';
import { InMemoryCatalogRepository } from '../../src/catalog/in-memory-repository.ts';
import type { ImportRow, LinkFile } from '../../src/catalog/import.ts';
import { EditorialError } from '../../src/editorial/service.ts';
import {
  loadSchedule,
  parseSchedule,
  parseXNotes,
  renderLoadReport,
  rollbackSchedule,
  type LoadInput,
} from '../../src/editorial/load.ts';
import { InMemoryEditorialStore } from '../../src/editorial/store.ts';
import {
  BEFORE_LAUNCH,
  catalogSnapshot,
  editorial,
  NOTES,
  spotify,
  work,
  type WorkSpec,
} from '../support/editorial.ts';
import { expectNoSpotify } from '../support/spotify-free.ts';

const date = (day: number) => `2027-01-${String(day).padStart(2, '0')}`;

const edition = (n: number, day: number, extra: Record<string, unknown> = {}) => ({
  date: date(day),
  title: `Tema ${n}`,
  artist: `Artista art_${n}`,
  dateLink: 'libre',
  pinned: false,
  reason: { es: 'Motivo editorial de prueba.', en: 'Editorial test reason.' },
  notes: NOTES,
  dataConfidence: 'alta',
  ...extra,
});
const row = (n: number, day: number): ImportRow => ({
  key: date(day),
  title: `Tema ${n}`,
  artist: `Artista art_${n}`,
  workId: `wrk_${n}`,
  recordingId: `rec_${n}`,
  outcome: 'created',
  failures: [],
});
/** Resultado con la forma de un archivo anterior a la política: trae ID y URL que se ignoran. */
const link = (n: number, verdict: 'verified' | 'review' = 'verified') => ({
  recordingId: `rec_${n}`,
  verdict,
  trackId: spotify(n),
  url: `https://open.spotify.com/track/${spotify(n)}`,
  reasons: [],
  checkedAt: '2026-12-01T00:00:00.000Z',
});

/** Una edición por obra desde el 1 de enero (la primera, fijada); las últimas, de reserva. */
function setup(
  specs: WorkSpec[] = [{}, {}, {}],
  { clock = { now: BEFORE_LAUNCH }, reserves = 0 } = {},
) {
  const works = specs.map((spec, i) => work(i + 1, spec));
  const scheduled = works.length - reserves;
  const source = catalogSnapshot(works);
  const catalog = new InMemoryCatalogRepository(source, async (id) =>
    Boolean(await store.get('WORKREF', id)),
  );
  const store: InMemoryEditorialStore = new InMemoryEditorialStore([], async (pk, id) => {
    const found = pk === 'WORK' ? await catalog.getWork(id) : null;
    return found && { pk, date: id, version: found.version, data: found };
  });
  const json = {
    period: { from: date(1), to: date(scheduled) },
    editions: works
      .slice(0, scheduled)
      .map((_, i) => edition(i + 1, i + 1, i === 0 ? { pinned: true } : {})),
    reserve: works.slice(scheduled).map((_, i) => ({
      title: `Tema ${scheduled + i + 1}`,
      artist: `Artista art_${scheduled + i + 1}`,
      editorialNotes: null,
      dataConfidence: 'alta',
    })),
  };
  const links: LinkFile = Object.fromEntries(works.map((_, i) => [`rec_${i + 1}`, link(i + 1)]));
  const input = (overrides: Partial<LoadInput> = {}): LoadInput => ({
    run: 'enero-2027',
    schedule: parseSchedule(json),
    rows: works.map((_, i) =>
      i < scheduled ? row(i + 1, i + 1) : { ...row(i + 1, 1), key: `reserva-${i - scheduled + 1}` },
    ),
    links,
    source,
    ...overrides,
  });
  const target = { store, catalog, now: () => clock.now };
  return { store, catalog, json, links, input, target, clock, ...editorial(store, catalog, clock) };
}

describe('carga de la programación aprobada', () => {
  it('propone, aprueba, enlaza, asigna y fija cada fecha, sin publicar antes del estreno', async () => {
    const t = setup();
    const report = await loadSchedule(t.target, t.input(), { write: true });
    expect(report.dates.map((d) => [d.date, d.status])).toEqual([
      [date(1), 'ready'],
      [date(2), 'ready'],
      [date(3), 'ready'],
    ]);
    const days = await t.service.calendar(date(1), date(3));
    expect(days.map((d) => [d.date, d.pinned, d.approvals, d.projected])).toEqual([
      [date(1), true, 'approved', true],
      [date(2), false, 'approved', true],
      [date(3), false, 'approved', true],
    ]);
    const before = new Date('2026-12-31T09:59:59Z');
    const zone = { timezone: 'Pacific/Kiritimati' };
    expect((await t.publicGet(`/api/tracks/${date(1)}`, before, zone)).status).toBe(404);
    expect((await t.publicGet('/api/tracks', before, zone)).body).not.toContain('Tema');
    expect(report.complete).toBe(true);
  });

  it('prepara las reservas aprobadas sin fecha y sin notas, con su enlace', async () => {
    const t = setup([{}, {}, {}, {}, { confidence: 'low' }], { reserves: 2 });
    const report = await loadSchedule(
      t.target,
      t.input({ accepted: { 'reserva-2': ['confidence'] } }),
      { write: true },
    );
    expect(report.reserves.map((r) => [r.key, r.status, r.linked])).toEqual([
      ['reserva-1', 'prepared', true],
      ['reserva-2', 'prepared', true],
    ]);
    const reserve = (await t.service.entries()).find((e) => e.entry.workId === 'wrk_4')!;
    expect(reserve).toMatchObject({ selection: true, notes: false });
    expect(reserve.entry.date).toBeUndefined();
    expect(report.complete).toBe(true);
  });

  it('el dry-run ensaya todo contra el destino sin escribir nada', async () => {
    const t = setup();
    const report = await loadSchedule(t.target, t.input(), { write: false });
    expect(report.write).toBe(false);
    expect(report.dates.every((d) => d.status === 'ready')).toBe(true);
    expect(t.store.snapshot()).toEqual([]);
  });

  it('repetir la carga no cambia nada', async () => {
    const t = setup();
    await loadSchedule(t.target, t.input(), { write: true });
    const first = t.store.snapshot();
    const again = await loadSchedule(t.target, t.input(), { write: true });
    expect(again.dates.every((d) => d.status === 'ready' && d.replayed)).toBe(true);
    expect(t.store.snapshot()).toEqual(first);
  });

  it('una revisión pendiente frena esa fecha hasta que Mati la acepta por escrito', async () => {
    const t = setup([{}, { confidence: 'low' }, {}]);
    const report = await loadSchedule(t.target, t.input(), { write: true });
    const second = report.dates[1]!;
    expect(second.status).toBe('review');
    expect(second.review).toEqual(['confidence']);
    expect(report.dates[2]!.status).toBe('ready');
    expect(renderLoadReport(report)).toContain('confidence');
    expect(second.linkVerdict).toBe('verified');
    expect(renderLoadReport(report)).not.toContain('sin dato');

    const accepted = await loadSchedule(
      t.target,
      t.input({ accepted: { [date(2)]: ['confidence'] } }),
      { write: true },
    );
    expect(accepted.dates.map((d) => d.status)).toEqual(['ready', 'ready', 'ready']);
  });

  it('sin enlace verificado la fecha queda asignada pero fuera de la proyección', async () => {
    const t = setup();
    const report = await loadSchedule(
      t.target,
      t.input({ links: { ...t.links, rec_3: link(3, 'review') } }),
      { write: true },
    );
    expect(report.dates[2]).toMatchObject({ status: 'assigned', linked: false, published: false });
    expect(report.dates[2]!.pending.join(' ')).toMatch(/enlace/);
    expect(report.complete).toBe(false);
    expect(await t.store.get('LINK', 'spotify#rec_3')).toBeNull();
    expect(renderLoadReport(report)).toMatch(/incompleta/);
  });

  it('una interrupción a mitad de la carga se recupera repitiéndola, sin duplicados', async () => {
    const clean = setup([{}, {}, {}, {}], { reserves: 1 });
    await loadSchedule(clean.target, clean.input(), { write: true });
    const expected = await clean.service.calendar(date(1), date(3));

    const t = setup([{}, {}, {}, {}], { reserves: 1 });
    let budget = 0;
    const flaky = {
      get: t.store.get.bind(t.store),
      list: t.store.list.bind(t.store),
      transact: async (writes: Parameters<typeof t.store.transact>[0]) => {
        if (budget-- <= 0) throw new Error('conexión perdida');
        return t.store.transact(writes);
      },
    };
    let attempts = 0;
    for (; attempts < 50;) {
      attempts += 1;
      budget = 3;
      const report = await loadSchedule({ ...t.target, store: flaky }, t.input(), {
        write: true,
      });
      if (report.complete) break;
      // El corte bloquea el paso y queda en el informe; la carga sigue con lo demás.
      const errors = [...report.dates, ...report.reserves].flatMap((d) => d.error ?? []);
      expect(errors.every((e) => e.code === 'INTERNAL' && e.message === 'conexión perdida')).toBe(
        true,
      );
    }
    expect(attempts).toBeGreaterThan(3);
    expect(attempts).toBeLessThan(50);
    const days = await t.service.calendar(date(1), date(3));
    const shape = (list: typeof days) =>
      list.map((d) => [d.date, d.pinned, d.approvals, d.projected]);
    expect(shape(days)).toEqual(shape(expected));
    expect((await t.service.entries()).length).toBe(4);
  });

  it('las notas atadas a una fecha exacta o a la actualidad quedan ligadas a esa fecha', async () => {
    const t = setup();
    t.json.editions[1]!.dateLink = 'exacta';
    t.json.editions[2]!.dateLink = '2027';
    await loadSchedule(t.target, t.input({ schedule: parseSchedule(t.json) }), { write: true });
    const entries = await t.service.entries();
    const bound = Object.fromEntries(entries.map((e) => [e.entry.date, e.entry.dateBound]));
    expect(bound).toEqual({ [date(1)]: undefined, [date(2)]: date(2), [date(3)]: undefined });
  });

  it('rechaza una importación que no corresponde a la programación antes de escribir', async () => {
    const t = setup();
    const rows = [row(1, 1), { ...row(2, 2), title: 'Otro tema' }, row(3, 3)];
    await expect(loadSchedule(t.target, t.input({ rows }), { write: true })).rejects.toThrow(
      /2027-01-02/,
    );
    await expect(
      loadSchedule(t.target, t.input({ rows: [row(1, 1), row(2, 2)] }), { write: true }),
    ).rejects.toThrow(/2027-01-03/);
    await expect(
      loadSchedule(t.target, t.input({ accepted: { '2027-02-01': ['confidence'] } }), {
        write: true,
      }),
    ).rejects.toThrow(/2027-02-01/);
    expect(t.store.snapshot()).toEqual([]);
  });

  it('copia al destino las obras que faltan y se detiene si una difiere', async () => {
    const t = setup();
    const empty = new InMemoryCatalogRepository();
    const store = new InMemoryEditorialStore([], async (pk, id) => {
      const found = pk === 'WORK' ? await empty.getWork(id) : null;
      return found && { pk, date: id, version: found.version, data: found };
    });
    const source = { ...t.input().source };
    source.works = source.works.map((w) => ({ ...w, version: 3 }));
    const target = { store, catalog: empty, now: () => BEFORE_LAUNCH };

    const dry = await loadSchedule(target, t.input({ source }), { write: false });
    expect(dry.catalog.copied).toBe(3);
    expect(await empty.listWorks()).toEqual([]);

    const report = await loadSchedule(target, t.input({ source }), { write: true });
    expect(report.catalog).toMatchObject({ copied: 3, identical: 0 });
    expect((await empty.getWork('wrk_1'))?.version).toBe(3);
    expect(report.dates.every((d) => d.status === 'ready')).toBe(true);

    const changed = structuredClone(source);
    changed.works[0]!.title.value = 'Otro título';
    await expect(
      loadSchedule(target, t.input({ source: changed }), { write: true }),
    ).rejects.toThrow(/wrk_1/);
  });

  it('un archivo con otras notas no se mezcla con la carga anterior', async () => {
    const t = setup();
    await loadSchedule(t.target, t.input(), { write: true });
    t.json.editions[1]!.notes = {
      es: 'Otra nota inventada para la misma canción, también sin proveedores externos.',
      en: 'Another made up note for the same song, also with no external providers.',
    };
    const report = await loadSchedule(t.target, t.input({ schedule: parseSchedule(t.json) }), {
      write: true,
    });
    expect(report.dates[1]).toMatchObject({ status: 'blocked', error: { code: 'REQUEST_REUSED' } });
  });
});

describe('reversión de la carga', () => {
  it('deja las fechas vacías, sin fijar y sin proyección, y rechaza las propuestas', async () => {
    const t = setup();
    await loadSchedule(t.target, t.input(), { write: true });
    const report = await rollbackSchedule(t.target, t.input(), {
      write: true,
      reason: 'ensayo de reversión',
    });
    expect(report.dates.map((d) => d.status)).toEqual(['reverted', 'reverted', 'reverted']);
    const days = await t.service.calendar(date(1), date(3));
    expect(days.map((d) => [d.entryId, d.pinned, d.projected])).toEqual([
      [undefined, false, false],
      [undefined, false, false],
      [undefined, false, false],
    ]);
    expect((await t.service.entries()).map((e) => e.status)).toEqual([
      'rejected',
      'rejected',
      'rejected',
    ]);
    expect(report.notes.join(' ')).toMatch(/modelo editorial/);
  });

  it('el dry-run de la reversión no escribe', async () => {
    const t = setup();
    await loadSchedule(t.target, t.input(), { write: true });
    const loaded = t.store.snapshot();
    const report = await rollbackSchedule(t.target, t.input(), { write: false, reason: 'ensayo' });
    expect(report.dates.every((d) => d.status === 'reverted')).toBe(true);
    expect(t.store.snapshot()).toEqual(loaded);
  });

  it('conserva lo que existía antes y lo que se cambió después de la carga', async () => {
    const t = setup([{}, {}, {}, {}, {}], { reserves: 1 });
    const input = t.input();
    input.schedule.editions.splice(3);
    input.rows = input.rows.filter((r) => r.key !== date(4));
    const preexisting = await t.approved(4);
    await t.service.assign('2027-02-10', preexisting);
    await loadSchedule(t.target, input, { write: true });
    const loaded = await t.service.why(date(2));
    await t.service.revise(loaded.day.entryId!, { rationale: 'Mati cambió el motivo' });

    const report = await rollbackSchedule(t.target, input, { write: true, reason: 'ensayo' });
    expect(report.dates.map((d) => [d.date, d.status])).toEqual([
      [date(1), 'reverted'],
      [date(2), 'modified'],
      [date(3), 'reverted'],
    ]);
    expect(report.reserves.map((r) => r.status)).toEqual(['reverted']);
    expect((await t.service.show(preexisting)).status).toBe('approved');
    expect((await t.service.calendar('2027-02-10', '2027-02-10'))[0]?.entryId).toBe(preexisting);
    expect((await t.service.calendar(date(2), date(2)))[0]?.entryId).toBe(loaded.day.entryId);
  });

  it('no toca fechas ya visibles ni ediciones de otra obra', async () => {
    const t = setup([{}, {}, {}, {}]);
    const input = t.input({ rows: t.input().rows.slice(0, 3) });
    input.schedule.editions.splice(3);
    await loadSchedule(t.target, input, { write: true });
    await t.service.postpone(date(3), {}, { reason: 'cambio' });
    await t.service.assign(date(3), await t.approved(4));
    // El 1/1 ya se ve en algún huso; el 2/1 todavía no.
    t.clock.now = new Date('2027-01-01T05:00:00Z');
    const report = await rollbackSchedule(t.target, input, { write: true, reason: 'ensayo' });
    expect(report.dates.map((d) => [d.date, d.status])).toEqual([
      [date(1), 'visible'],
      [date(2), 'reverted'],
      [date(3), 'other'],
    ]);
    expect((await t.service.calendar(date(3), date(3)))[0]?.entryId).toBeDefined();
  });

  it('una carga revertida no se repite con el mismo nombre de carga', async () => {
    const t = setup();
    await loadSchedule(t.target, t.input(), { write: true });
    await rollbackSchedule(t.target, t.input(), { write: true, reason: 'ensayo' });
    const again = await loadSchedule(t.target, t.input(), { write: true });
    expect(again.dates.every((d) => d.status === 'blocked')).toBe(true);
    expect(again.dates[0]!.error?.message).toMatch(/--run/);
    const fresh = await loadSchedule(t.target, t.input({ run: 'enero-2027-b' }), { write: true });
    expect(fresh.dates.every((d) => d.status === 'ready')).toBe(true);
  });
});

describe('casos de la revisión independiente', () => {
  it('una revisión que aparece al asignar se acepta después sin chocar con la aprobación', async () => {
    const t = setup([
      {},
      { title: 'Mismo tema' },
      { title: 'Mismo tema', identity: 'provisional' },
    ]);
    const first = await loadSchedule(t.target, t.input(), { write: true });
    const third = first.dates[2]!;
    expect(third.status).toBe('review');
    expect(third.review.some((c) => c.startsWith('title-collision:'))).toBe(true);
    const again = await loadSchedule(t.target, t.input({ accepted: { [date(3)]: third.review } }), {
      write: true,
    });
    expect(again.dates[2]).toMatchObject({ status: 'ready' });
  });

  it('una reversión interrumpida se completa repitiéndola y no deja fechas fijadas vacías', async () => {
    const t = setup();
    await loadSchedule(t.target, t.input(), { write: true });
    let budget = 0;
    const flaky = {
      get: t.store.get.bind(t.store),
      list: t.store.list.bind(t.store),
      transact: async (writes: Parameters<typeof t.store.transact>[0]) => {
        if (budget-- <= 0) throw new Error('conexión perdida');
        return t.store.transact(writes);
      },
    };
    for (let attempt = 0; attempt < 20; attempt += 1) {
      budget = 1;
      const report = await rollbackSchedule({ ...t.target, store: flaky }, t.input(), {
        write: true,
        reason: 'ensayo',
      });
      if (report.dates.every((d) => d.status !== 'blocked')) break;
    }
    const days = await t.service.calendar(date(1), date(3));
    expect(days.map((d) => [d.entryId, d.pinned])).toEqual([
      [undefined, false],
      [undefined, false],
      [undefined, false],
    ]);
    const fresh = await loadSchedule(t.target, t.input({ run: 'enero-2027-b' }), { write: true });
    expect(fresh.complete).toBe(true);
  });

  it('la reversión conserva una propuesta que Mati pospuso después de la carga', async () => {
    const t = setup();
    await loadSchedule(t.target, t.input(), { write: true });
    await t.service.postpone(date(2), {}, { reason: 'la reubico más adelante' });
    const report = await rollbackSchedule(t.target, t.input(), { write: true, reason: 'ensayo' });
    expect(report.dates.map((d) => d.status)).toEqual(['reverted', 'other', 'reverted']);
    const kept = (await t.service.entries()).find((e) => e.entry.workId === 'wrk_2')!;
    expect(kept.status).not.toBe('rejected');
  });

  it('no pisa una identificación propia que ya existía', async () => {
    const t = setup();
    const accepted = { identification: 'accepted', tolerate: ['other-version'] } as const;
    await t.service.link('rec_2', accepted, { reason: 'versión aceptada por Mati' });
    const report = await loadSchedule(t.target, t.input(), { write: true });
    expect(report.dates[1]).toMatchObject({ status: 'ready', linked: true });
    expect((await t.store.get('LINK', 'spotify#rec_2'))?.data).toMatchObject(accepted);
  });

  it('registra solo la identificación verified: los IDs del archivo de enlaces no se copian', async () => {
    const t = setup();
    await loadSchedule(t.target, t.input(), { write: true });
    expect((await t.store.get('LINK', 'spotify#rec_1'))?.data).toEqual({
      identification: 'verified',
      linkedAt: expect.any(String),
    });
    expectNoSpotify(t.store.snapshot(), spotify(1), spotify(2), spotify(3));
  });

  it('una corrección posterior del catálogo destino no impide repetir la carga', async () => {
    const t = setup();
    await loadSchedule(t.target, t.input(), { write: true });
    const current = (await t.catalog.getWork('wrk_2'))!;
    await t.catalog.commit({
      works: [{ ...current, version: current.version + 1, credit: { ...current.credit } }],
    });
    const again = await loadSchedule(t.target, t.input(), { write: true });
    expect(again.dates.every((d) => d.status === 'ready')).toBe(true);
  });

  it('un artista que falta en el origen y en el destino detiene la carga antes de escribir', async () => {
    const t = setup();
    const empty = new InMemoryCatalogRepository();
    const store = new InMemoryEditorialStore();
    const source = { ...t.input().source, artists: t.input().source.artists.slice(1) };
    await expect(
      loadSchedule({ store, catalog: empty, now: () => BEFORE_LAUNCH }, t.input({ source }), {
        write: true,
      }),
    ).rejects.toThrow(/art_1/);
    expect(await empty.listWorks()).toEqual([]);
  });

  it('una fecha que ya es visible no se carga sin una decisión explícita', async () => {
    const t = setup();
    t.clock.now = new Date('2026-12-31T12:00:00Z');
    const report = await loadSchedule(t.target, t.input(), { write: true });
    expect(report.dates[0]).toMatchObject({
      status: 'blocked',
      error: { code: 'ALREADY_VISIBLE' },
    });
    expect(report.dates[1]!.status).toBe('ready');
    expect((await t.service.calendar(date(1), date(1)))[0]?.entryId).toBeUndefined();
  });

  it('informa como bloqueada la fecha que ocupa otra entrada en una corrida repetida', async () => {
    const t = setup([{}, {}, {}, {}]);
    const input = t.input({ rows: t.input().rows.slice(0, 3) });
    input.schedule.editions.splice(3);
    await loadSchedule(t.target, input, { write: true });
    await t.service.postpone(date(3), {}, { reason: 'cambio' });
    await t.service.assign(date(3), await t.approved(4));
    const again = await loadSchedule(t.target, input, { write: true });
    expect(again.dates[2]!.status).not.toBe('ready');
    expect(again.complete).toBe(false);
  });

  it('dos cargas simultáneas con el mismo nombre no duplican propuestas', async () => {
    const t = setup();
    await Promise.allSettled([
      loadSchedule(t.target, t.input(), { write: true }),
      loadSchedule(t.target, t.input(), { write: true }),
    ]);
    const last = await loadSchedule(t.target, t.input(), { write: true });
    expect(last.complete).toBe(true);
    expect((await t.service.entries()).length).toBe(3);
  });

  it('un error inesperado bloquea la fecha y la carga sigue con el resto', async () => {
    const t = setup();
    let failOnce = true;
    const store = {
      get: t.store.get.bind(t.store),
      list: t.store.list.bind(t.store),
      transact: async (writes: Parameters<typeof t.store.transact>[0]) => {
        const key = (w: (typeof writes)[number]) => (w.type === 'put' ? w.item : w.key);
        if (failOnce && writes.some((w) => key(w).pk === 'DAY' && key(w).date === date(2))) {
          failOnce = false;
          throw new Error('demasiadas solicitudes');
        }
        return t.store.transact(writes);
      },
    };
    const report = await loadSchedule({ ...t.target, store }, t.input(), { write: true });
    expect(report.dates[1]).toMatchObject({ status: 'blocked', error: { code: 'INTERNAL' } });
    expect(report.dates[2]!.status).toBe('ready');
  });

  it('exige que las fechas estén dentro del período declarado', () => {
    const t = setup();
    expect(() => parseSchedule({ ...t.json, period: { from: date(2), to: date(3) } })).toThrow(
      /período/,
    );
  });
});

describe('formato de la programación', () => {
  it('exige fecha, título, artista, motivo y notas en cada edición', () => {
    expect(() => parseSchedule({ editions: [{ date: date(1), title: 'T' }] })).toThrow(
      EditorialError,
    );
    expect(() => parseSchedule({ editions: [] })).toThrow(/ediciones/);
  });
});

describe('notas de X en la carga', () => {
  const xText = (n: number) => `Song ${n} picked for the test, with a note written only for X.`;
  const xNotes = (approved = false, days = [1, 2, 3]) =>
    parseXNotes({
      notes: Object.fromEntries(days.map((d) => [date(d), { text: xText(d), approved }])),
    });

  it('guarda las notas de X como propuestas sin aprobar y sin tocar la proyección', async () => {
    const t = setup();
    const plain = setup();
    await loadSchedule(plain.target, plain.input(), { write: true });
    const report = await loadSchedule(t.target, t.input({ xNotes: xNotes() }), { write: true });
    expect(report.dates.map((d) => d.xNote?.status)).toEqual(['set', 'set', 'set']);
    expect(report.complete).toBe(true);
    const entries = (await t.service.entries()).sort((a, b) =>
      (a.entry.date ?? '').localeCompare(b.entry.date ?? ''),
    );
    expect(
      entries.map((e) => [e.entry.xNote?.text, e.entry.xNoteApproval, e.entry.revision]),
    ).toEqual([1, 2, 3].map((d) => [xText(d), undefined, 1]));
    expect(await t.projected()).toEqual(await plain.projected());
    expect((await t.service.xPost(date(1))).status).toBe('pending');
    expect(renderLoadReport(report)).toContain('nota de X guardada sin aprobar');
  });

  it('sin archivo de notas de X la carga sigue igual que antes', async () => {
    const t = setup();
    const report = await loadSchedule(t.target, t.input(), { write: true });
    expect(report.dates.every((d) => d.xNote === undefined)).toBe(true);
  });

  it('es idempotente y no pisa una nota editada después de la carga', async () => {
    const t = setup();
    await loadSchedule(t.target, t.input({ xNotes: xNotes() }), { write: true });
    const edited = `${xText(2)} Edited by hand.`;
    await t.service.setXNote(date(2), { text: edited });
    const first = t.store.snapshot();
    const again = await loadSchedule(t.target, t.input({ xNotes: xNotes() }), { write: true });
    expect(again.dates.map((d) => d.xNote?.status)).toEqual(['unchanged', 'kept', 'unchanged']);
    expect(t.store.snapshot()).toEqual(first);
    expect((await t.service.show(again.dates[1]!.entryId!)).entry.xNote?.text).toBe(edited);
  });

  it('solo aprueba lo que el archivo marca como aprobado, también en una corrida posterior', async () => {
    const t = setup();
    await loadSchedule(t.target, t.input({ xNotes: xNotes() }), { write: true });
    const report = await loadSchedule(t.target, t.input({ xNotes: xNotes(true, [1]) }), {
      write: true,
    });
    expect(report.dates.map((d) => d.xNote?.status)).toEqual(['approved', undefined, undefined]);
    expect((await t.service.xPost(date(1))).status).toBe('approved');
    expect((await t.service.xPost(date(2))).status).toBe('pending');
  });

  it('no reaprueba una aprobación vencida: la informa para revisarla a mano', async () => {
    const t = setup();
    const first = await loadSchedule(t.target, t.input({ xNotes: xNotes(true, [1]) }), {
      write: true,
    });
    expect(first.dates[0]!.xNote?.status).toBe('approved');
    const { entry } = await t.service.show(first.dates[0]!.entryId!);
    await t.service.revise(entry.id, {
      notes: { en: `${entry.notes.en} Revised by hand.` },
      approve: true,
    });
    expect((await t.service.xPost(date(1))).status).toBe('pending');
    const again = await loadSchedule(t.target, t.input({ xNotes: xNotes(true, [1]) }), {
      write: true,
    });
    expect(again.dates[0]!.xNote?.status).toBe('stale');
    expect((await t.service.xPost(date(1))).status).toBe('pending');
    expect(renderLoadReport(again)).toContain('aprobarla a mano');
  });

  it('informa la nota de X que no se pudo cargar porque la edición no se propuso', async () => {
    const t = setup();
    await loadSchedule(t.target, t.input(), { write: true });
    t.json.editions[1]!.notes = {
      es: 'Otra nota inventada para la misma canción, también sin proveedores externos.',
      en: 'Another made up note for the same song, also with no external providers.',
    };
    const report = await loadSchedule(
      t.target,
      t.input({ schedule: parseSchedule(t.json), xNotes: xNotes() }),
      { write: true },
    );
    expect(report.dates[1]).toMatchObject({ status: 'blocked', xNote: { status: 'skipped' } });
    expect(renderLoadReport(report)).toContain('nota de X sin cargar');
  });

  it('un texto inválido marcado como aprobado no bloquea la fecha: se informa', async () => {
    const t = setup();
    const notes = parseXNotes({ notes: { [date(1)]: { text: 'Too short.', approved: true } } });
    const report = await loadSchedule(t.target, t.input({ xNotes: notes }), { write: true });
    expect(report.dates[0]).toMatchObject({ status: 'ready', xNote: { status: 'error' } });
    expect(report.complete).toBe(true);
  });

  it('prepara el texto aunque la fecha quede bloqueada por una revisión, sin desbloquearla', async () => {
    const t = setup([{}, { confidence: 'low' }, {}]);
    const report = await loadSchedule(t.target, t.input({ xNotes: xNotes() }), { write: true });
    expect(report.dates[1]).toMatchObject({ status: 'review', xNote: { status: 'set' } });
    expect(await t.service.calendar(date(2), date(2))).toEqual([]);
  });

  it('el dry-run no escribe las notas de X', async () => {
    const t = setup();
    const report = await loadSchedule(t.target, t.input({ xNotes: xNotes() }), { write: false });
    expect(report.dates.map((d) => d.xNote?.status)).toEqual(['set', 'set', 'set']);
    expect(t.store.snapshot()).toEqual([]);
  });

  it('la reversión sigue funcionando con notas de X guardadas', async () => {
    const t = setup();
    await loadSchedule(t.target, t.input({ xNotes: xNotes() }), { write: true });
    const report = await rollbackSchedule(t.target, t.input(), { write: true, reason: 'ensayo' });
    expect(report.dates.map((d) => d.status)).toEqual(['reverted', 'reverted', 'reverted']);
  });

  it('rechaza un archivo mal formado o con fechas fuera de la programación', async () => {
    expect(() => parseXNotes({ notes: { [date(1)]: 'texto suelto' } })).toThrow(EditorialError);
    expect(() => parseXNotes({ notes: { 'no-es-fecha': { text: 'x' } } })).toThrow(/fecha/);
    expect(() => parseXNotes({ notes: { [date(1)]: { text: 'x', approved: 'si' } } })).toThrow(
      /approved/,
    );
    const t = setup();
    await expect(
      loadSchedule(t.target, t.input({ xNotes: xNotes(false, [9]) }), { write: true }),
    ).rejects.toThrow(/programación/);
    expect(t.store.snapshot()).toEqual([]);
  });
});

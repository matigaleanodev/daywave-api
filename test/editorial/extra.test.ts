import { describe, expect, it } from 'vitest';
import {
  extraPlaylistCutoff,
  isExtraVisible,
  parseExtraKey,
  publishWindow,
  toPublicExtraFields,
  type ExtraEdition,
} from '../../src/editorial/extra.ts';
import { createExtraReader } from '../../src/editorial/extra-reader.ts';
import { EditorialError, type Command } from '../../src/editorial/service.ts';
import type { EditorialStore } from '../../src/editorial/store.ts';
import { NOTES, VERIFIED, work, world } from '../support/editorial.ts';
import { expectNoSpotify } from '../support/spotify-free.ts';

const code = (expected: string) => expect.objectContaining({ code: expected }) as unknown as Error;
const rules = async (promise: Promise<unknown>) => {
  const error = (await promise.then(
    () => undefined,
    (e: unknown) => e,
  )) as EditorialError;
  expect(error).toBeInstanceOf(EditorialError);
  return [...(error.evaluation?.blocking ?? []), ...(error.evaluation?.review ?? [])].map(
    (r) => r.code,
  );
};

const DATE = '2027-03-10';
const PUBLISH_AT = '2027-03-10T15:00:00.000Z';
const ORDER: Command = { reason: 'decisión editorial de Mati', principal: 'arn:aws:sts::1:mati' };

/** Mundo con el modelo editorial activo (una ordinaria lejana) y el catálogo pedido. */
async function setup(works = [work(1), work(2), work(3)]) {
  const w = world([...works, work(99)]);
  await w.service.assign('2027-12-30', await w.approved(99));
  const linked = async (n: number) => {
    await w.service.link(`rec_${n}`, VERIFIED);
  };
  const extra = (
    input: Partial<Parameters<typeof w.service.requestExtra>[0]> = {},
    command: Command = ORDER,
  ) =>
    w.service.requestExtra(
      { date: DATE, publishAt: PUBLISH_AT, workId: 'wrk_1', notes: NOTES, ...input },
      command,
    );
  const reader = createExtraReader(w.store);
  return { ...w, linked, extra, reader };
}

const tracks = async (store: EditorialStore) => store.list('TRACK');

describe('extraordinarias: creación', () => {
  it('crea una extraordinaria completa sin tocar la programación ordinaria (X-2)', async () => {
    const w = await setup();
    await w.service.assign(DATE, await w.approved(2));
    await w.linked(1);
    const before = {
      days: await w.store.list('DAY'),
      tracks: await tracks(w.store),
      entries: await w.store.list('ENTRY'),
      bank: await w.store.list('BANK'),
    };
    const result = await w.extra({ ephemerisId: 'eph_1', guideVersion: 'guide-3' });
    const extra = result.data;
    expect(extra).toMatchObject({
      pk: 'EXTRA',
      date: `${DATE}#${extra.id}`,
      version: 1,
      editionDate: DATE,
      publishAt: PUBLISH_AT,
      title: 'Tema 1',
      artist: 'Artista art_1',
      album: 'Disco 1',
      releaseYear: 1990,
      description: NOTES.es,
      descriptionEn: NOTES.en,
      workId: 'wrk_1',
      recordingId: 'rec_1',
      artistId: 'art_1',
      rulesVersion: 'policy-1.2',
      guideVersion: 'guide-3',
      ephemerisId: 'eph_1',
      request: {
        reason: ORDER.reason,
        actor: 'mati',
        principal: ORDER.principal,
        requestId: result.requestId,
        eventId: result.eventId,
        acceptedReviews: [],
      },
    });
    expect(parseExtraKey(extra.date)).toEqual({ editionDate: DATE, id: extra.id });
    expect(await w.store.get('EXTRA', extra.date)).toEqual(extra);
    // Sin datos de Spotify, ni en el ítem ni en el evento de creación.
    expectNoSpotify(extra);
    const events = [...(await w.store.list('EVENT#2026')), ...(await w.store.list('EVENT#2027'))];
    expect(events.some((e) => (e.data as { action: string }).action === 'extra-created')).toBe(
      true,
    );
    expectNoSpotify(events);
    expect((await w.store.get('CLAIM', 'work#2027#wrk_1'))?.data).toEqual({
      date: DATE,
      extraId: extra.id,
    });
    const [event] = await w.service
      .history({ workId: 'wrk_1' })
      .then((e) => e.filter((x) => x.action === 'extra-created'));
    expect(event).toMatchObject({
      id: result.eventId,
      actor: 'mati',
      principal: ORDER.principal,
      reason: ORDER.reason,
      date: DATE,
      artistId: 'art_1',
    });
    // La ordinaria de la misma fecha, su numeración y el banco quedan intactos.
    expect({
      days: await w.store.list('DAY'),
      tracks: await tracks(w.store),
      entries: await w.store.list('ENTRY'),
      bank: await w.store.list('BANK'),
    }).toEqual(before);
  });

  it('usa la grabación preferida si no se indica otra', async () => {
    const w = await setup();
    await w.service.link('rec_1b', VERIFIED);
    await expect(w.extra()).rejects.toEqual(code('RULE_VIOLATION'));
    const other = await w.extra({ recordingId: 'rec_1b' });
    expect(other.data).toMatchObject({ recordingId: 'rec_1b' });
    expectNoSpotify(other.data);
  });

  it('exige motivo, actor Mati y modelo activo (D-12)', async () => {
    const w = await setup();
    await w.linked(1);
    await expect(w.extra({}, { ...ORDER, reason: undefined })).rejects.toEqual(code('INVALID'));
    await expect(w.extra({}, { ...ORDER, reason: '   ' })).rejects.toEqual(code('INVALID'));
    expect(await rules(w.extra({}, { ...ORDER, actor: 'system' }))).toEqual(['request']);
    expect(await w.store.list('EXTRA')).toEqual([]);

    const fresh = world([work(1)]);
    await fresh.service.link('rec_1', VERIFIED);
    const request = () =>
      fresh.service.requestExtra(
        { date: DATE, publishAt: PUBLISH_AT, workId: 'wrk_1', notes: NOTES },
        ORDER,
      );
    await expect(request()).rejects.toEqual(code('RULE_VIOLATION'));
    expect(await fresh.store.list('EXTRA')).toEqual([]);
  });

  it('valida fecha, instante, ventana de publicación y notas', async () => {
    const w = await setup();
    await w.linked(1);
    const invalid = (input: Parameters<typeof w.extra>[0]) =>
      expect(w.extra(input)).rejects.toEqual(code('INVALID'));
    await invalid({ date: '2027-02-30' });
    await invalid({ date: '2026-12-31', publishAt: '2026-12-31T12:00:00Z' });
    await invalid({ publishAt: '2027-03-10 15:00' });
    await invalid({ publishAt: '2027-03-10T15:00:00-03:00' });
    const { from, to } = publishWindow(DATE);
    expect({ from, to }).toEqual({
      from: '2027-03-09T10:00:00.000Z',
      to: '2027-03-11T12:00:00.000Z',
    });
    await invalid({ publishAt: '2027-03-09T09:59:59.999Z' });
    await invalid({ publishAt: to });
    await invalid({ notes: { es: NOTES.es, en: '' } });
    await invalid({ notes: { es: NOTES.es } as never });
    await invalid({ workId: '' });
    await invalid({ ephemerisId: '' });
    await invalid({ accept: 'x' as never });
    expect(await w.store.list('EXTRA')).toEqual([]);
    // Los extremos válidos de la ventana.
    await w.extra({ publishAt: from });
    await w.linked(2);
    await w.extra({ workId: 'wrk_2', publishAt: '2027-03-11T11:59:59.999Z' });
    expect(await w.store.list('EXTRA')).toHaveLength(2);
  });

  it('no existe la obra o la grabación', async () => {
    const w = await setup();
    await expect(w.extra({ workId: 'wrk_404' })).rejects.toEqual(code('NOT_FOUND'));
    await expect(w.extra({ recordingId: 'rec_404' })).rejects.toEqual(code('NOT_FOUND'));
  });

  it('dry-run evalúa sin escribir', async () => {
    const w = await setup();
    await w.linked(1);
    const before = w.store.snapshot();
    const result = await w.extra({}, { ...ORDER, dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.data.title).toBe('Tema 1');
    expect(w.store.snapshot()).toEqual(before);
  });

  it('repetir el pedido devuelve el mismo resultado; otro cuerpo con el mismo id falla', async () => {
    const w = await setup();
    await w.linked(1);
    const order = { ...ORDER, requestId: 'extra-1' };
    const first = await w.extra({}, order);
    const second = await w.extra({}, order);
    expect(second.replayed).toBe(true);
    expect(second.data).toEqual(first.data);
    expect(second.eventId).toBe(first.eventId);
    expect(await w.store.list('EXTRA')).toHaveLength(1);
    await expect(w.extra({ publishAt: '2027-03-10T16:00:00Z' }, order)).rejects.toEqual(
      code('REQUEST_REUSED'),
    );
    await expect(w.extra({}, { ...order, reason: 'otro motivo' })).rejects.toEqual(
      code('REQUEST_REUSED'),
    );
  });

  it('varias extraordinarias en la misma fecha conviven; sin cupo anual (X-4)', async () => {
    const works = [1, 2, 3, 4, 5, 6].map((n) => work(n, { artistId: `art_${n}` }));
    const w = await setup(works);
    for (const n of [1, 2, 3, 4, 5, 6]) await w.linked(n);
    for (const n of [1, 2, 3]) await w.extra({ workId: `wrk_${n}` });
    await w.extra({ workId: 'wrk_4', date: '2027-05-01', publishAt: '2027-05-01T03:00:00Z' });
    await w.extra({ workId: 'wrk_5', date: '2027-07-01', publishAt: '2027-07-01T03:00:00Z' });
    const all = await w.reader.listExtras();
    expect(all).toHaveLength(5);
    expect(new Set(all.map((e) => e.date)).size).toBe(5);
    expect(
      (await w.reader.listExtras({ from: DATE, to: DATE })).map((e) => e.workId).sort(),
    ).toEqual(['wrk_1', 'wrk_2', 'wrk_3']);
  });
});

describe('extraordinarias: reglas editoriales', () => {
  it('D-1: rechaza una obra ya publicada o programada en el año, también si es otra extra (X-3, X-5)', async () => {
    const w = await setup();
    const id = await w.approved(1);
    await w.service.assign('2027-01-20', id);
    expect(await rules(w.extra())).toContain('work-repeat');
    // Programada más adelante: por ahora se rechaza y la ordinaria no cambia.
    const w2 = await setup();
    await w2.service.assign('2027-09-01', await w2.approved(1));
    const snapshot = await w2.store.list('DAY');
    expect(await rules(w2.extra())).toContain('work-repeat');
    expect(await w2.store.list('DAY')).toEqual(snapshot);
    // Otra extraordinaria con la misma obra, aun con otra grabación.
    const w3 = await setup();
    await w3.linked(1);
    await w3.service.link('rec_1b', VERIFIED);
    await w3.extra();
    expect(
      await rules(
        w3.extra({ date: '2027-08-01', publishAt: '2027-08-01T00:00:00Z', recordingId: 'rec_1b' }),
      ),
    ).toContain('work-repeat');
    // Otro año sí.
    await w3.extra({ date: '2028-03-10', publishAt: '2028-03-10T00:00:00Z' });
  });

  it('el reclamo de la obra bloquea aunque el listado no muestre a su dueño', async () => {
    const w = await setup();
    await w.linked(1);
    await w.store.transact([
      {
        type: 'put',
        item: {
          pk: 'CLAIM',
          date: 'work#2027#wrk_1',
          version: 1,
          data: { date: '2027-06-01', entryId: 'ent_x' },
        },
      },
    ]);
    expect(await rules(w.extra())).toEqual(['work-repeat']);
  });

  it('una ordinaria posterior no puede repetir la obra de una extraordinaria', async () => {
    const w = await setup();
    await w.linked(1);
    await w.extra();
    const { data } = await w.service.propose({
      workId: 'wrk_1',
      recordingId: 'rec_1b',
      notes: NOTES,
    });
    await w.service.approve(data.id);
    expect(await rules(w.service.assign('2027-11-01', data.id))).toContain('work-repeat');
  });

  it('D-2: la ventana de 20 días cuenta ordinarias y extras; solo se saltea con excepción explícita', async () => {
    const works = [
      work(1, { artistId: 'art_x' }),
      work(2, { artistId: 'art_x' }),
      work(3, { artistId: 'art_x' }),
    ];
    const w = await setup(works);
    await w.service.assign('2027-03-01', await w.approved(2));
    await w.linked(1);
    expect(await rules(w.extra())).toEqual(['artist-window']);
    await expect(w.extra({ exception: { kind: 'E-3', reason: '' } })).rejects.toEqual(
      code('RULE_VIOLATION'),
    );
    const ok = await w.extra({
      exception: { kind: 'E-3', reason: 'aniversario elegido por Mati' },
    });
    expect(ok.evaluation?.exceptionsUsed).toEqual([
      { kind: 'E-3', reason: 'aniversario elegido por Mati' },
    ]);
    expect(ok.data.request.exception?.kind).toBe('E-3');
    // E-1 y E-2 no valen para una extra, ni con evidencia (política §4: solo E-3).
    await w.linked(3);
    for (const kind of ['E-1', 'E-2'] as const) {
      await expect(
        w.extra({ workId: 'wrk_3', exception: { kind, reason: 'efeméride', evidence: 'eph_123' } }),
      ).rejects.toEqual(code('INVALID'));
    }
    expect(await w.store.list('EXTRA')).toHaveLength(1);
  });

  it('las ordinarias asignadas después cuentan la extra para D-2; las ya programadas no se comprometen', async () => {
    const works = [
      work(1, { artistId: 'art_x' }),
      work(2, { artistId: 'art_x' }),
      work(3, { artistId: 'art_x' }),
    ];
    const w = await setup(works);
    await w.service.assign('2027-03-25', await w.approved(2));
    await w.linked(1);
    await w.extra({ exception: { kind: 'E-3', reason: 'decisión de Mati' } });
    // La programada antes sigue sana en la revalidación.
    const window = await w.service.assessWindow({ from: '2027-03-20', to: '2027-03-30' });
    expect(window.dates.find((d) => d.date === '2027-03-25')).toMatchObject({
      status: 'ok',
      blocking: [],
    });
    // Una asignación nueva sí ve la extra.
    const third = await w.approved(3);
    expect(await rules(w.service.assign('2027-02-25', third))).toEqual(['artist-window']);
    await w.service.assign('2027-04-15', third);
    // Revisar o reconfirmar la ordinaria ya programada tampoco la compromete.
    const why = await w.service.why('2027-03-25');
    expect('evaluation' in why ? why.evaluation.blocking : []).toEqual([]);
    expect('evaluation' in why).toBe(true);
    const day = await w.store.get('DAY', '2027-03-25');
    const entryId = (day?.data as { entryId: string }).entryId;
    await expect(w.service.assign('2027-03-25', entryId)).resolves.toBeDefined();
  });

  it('una ordinaria no toma el reclamo de una extraordinaria aunque el listado no la vea', async () => {
    const w = await setup();
    await w.store.transact([
      {
        type: 'put',
        item: {
          pk: 'CLAIM',
          date: 'work#2027#wrk_2',
          version: 1,
          data: { date: '2027-06-01', extraId: 'ext_AAAAAAAAAAAA' },
        },
      },
    ]);
    await expect(w.service.assign('2027-11-01', await w.approved(2))).rejects.toEqual(
      code('RULE_VIOLATION'),
    );
    expect((await w.store.get('CLAIM', 'work#2027#wrk_2'))?.data).toEqual({
      date: '2027-06-01',
      extraId: 'ext_AAAAAAAAAAAA',
    });
  });

  it('vetos, género, datos y revisiones', async () => {
    const works = [
      work(1),
      work(2, { genre: 'rejected' }),
      work(3, { album: null }),
      work(4, { genre: 'review' }),
      work(5, { confidence: 'low' }),
    ];
    const w = await setup(works);
    for (const n of [1, 2, 3, 4, 5]) await w.linked(n);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'no va' });
    expect(await rules(w.extra())).toContain('veto-work');
    expect(await rules(w.extra({ workId: 'wrk_2' }))).toContain('genre-excluded');
    expect(await rules(w.extra({ workId: 'wrk_3' }))).toContain('data');
    await expect(w.extra({ workId: 'wrk_4' })).rejects.toEqual(code('REVIEW_REQUIRED'));
    const accepted = await w.extra({ workId: 'wrk_4', accept: ['genre'] });
    expect(accepted.data.request.acceptedReviews).toEqual(['genre']);
    expect(await rules(w.extra({ workId: 'wrk_5' }))).toEqual(['confidence']);
    await w.service.setVeto('artist', 'art_5', true, { reason: 'no va' });
    expect(await rules(w.extra({ workId: 'wrk_5', accept: ['confidence'] }))).toContain(
      'veto-artist',
    );
  });

  it('sin enlace o con la pista confirmada no disponible no se crea', async () => {
    const w = await setup();
    expect(await rules(w.extra())).toEqual(['link']);
    await w.linked(1);
    const link = (await w.store.get('LINK', 'spotify#rec_1'))!;
    await w.store.transact([
      {
        type: 'put',
        item: {
          ...link,
          version: (link.version ?? 0) + 1,
          data: {
            ...(link.data as object),
            // Forma de A2: atada a la grabación y a su identificación, sin IDs de Spotify.
            availability: {
              recordingId: 'rec_1',
              identification: 'verified',
              tolerate: [],
              status: 'unavailable',
              negatives: 2,
              attempts: 0,
            },
          },
        },
        expect: link.version ?? 'absent',
      },
    ]);
    expect(await rules(w.extra())).toEqual(['link-unavailable']);
  });

  it('no la frenan la semana protegida ni una fecha fijada: no toca la ordinaria', async () => {
    const w = await setup();
    const id = await w.approved(2);
    await w.service.assign(DATE, id);
    await w.service.setPinned(DATE, true, { reason: 'fijada' });
    w.clock.now = new Date('2027-03-08T12:00:00Z');
    await w.linked(1);
    await w.extra();
    expect((await w.store.get('DAY', DATE))?.data).toMatchObject({ entryId: id, pinned: true });
  });
});

describe('extraordinarias: concurrencia', () => {
  it('extra y asignación ordinaria de la misma obra a la vez: gana una', async () => {
    const w = await setup();
    const id = await w.approved(1);
    const results = await Promise.allSettled([w.extra(), w.service.assign('2027-06-01', id)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await w.store.list('CLAIM')).toHaveLength(2); // wrk_99 y la ganadora
  });

  it('dos extras con la misma obra a la vez: gana una', async () => {
    const w = await setup();
    await w.linked(1);
    const results = await Promise.allSettled([
      w.extra(),
      w.extra({ date: '2027-04-01', publishAt: '2027-04-01T00:00:00Z' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await w.store.list('EXTRA')).toHaveLength(1);
  });

  it('extra y ordinaria del mismo artista dentro de la ventana a la vez: gana una', async () => {
    const w = await setup([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    const id = await w.approved(2);
    await w.linked(1);
    const results = await Promise.allSettled([w.extra(), w.service.assign('2027-03-15', id)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('dos extras distintas en la misma fecha a la vez: ambas', async () => {
    const w = await setup();
    await w.linked(1);
    await w.linked(2);
    const results = await Promise.allSettled([w.extra(), w.extra({ workId: 'wrk_2' })]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await w.store.list('EXTRA')).toHaveLength(2);
  });

  it('el mismo pedido repetido a la vez crea una sola', async () => {
    const w = await setup();
    await w.linked(1);
    const order = { ...ORDER, requestId: 'a-la-vez' };
    const results = await Promise.allSettled([w.extra({}, order), w.extra({}, order)]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(await w.store.list('EXTRA')).toHaveLength(1);
  });

  it('un fallo de la transacción no deja nada a medias', async () => {
    const w = await setup();
    await w.linked(1);
    const before = w.store.snapshot();
    const transact = w.store.transact.bind(w.store);
    w.store.transact = () => Promise.reject(new Error('sin red'));
    await expect(w.extra()).rejects.toThrow('sin red');
    w.store.transact = transact;
    expect(w.store.snapshot()).toEqual(before);
  });
});

describe('extraordinarias: visibilidad y lectura', () => {
  const extra = { publishAt: '2027-03-10T15:00:00.000Z' };

  it('se ve desde su instante absoluto, sin zona horaria', () => {
    expect(isExtraVisible(extra, new Date('2027-03-10T14:59:59.999Z'))).toBe(false);
    expect(isExtraVisible(extra, new Date('2027-03-10T15:00:00.000Z'))).toBe(true);
    expect(isExtraVisible(extra, new Date('2027-03-11T15:00:00.000Z'))).toBe(true);
  });

  it('corte de playlist en D+1 12:00 UTC', () => {
    expect(extraPlaylistCutoff('2027-12-31')).toBe('2028-01-01T12:00:00.000Z');
  });

  it('lo público no lleva datos del pedido ni identificadores internos', async () => {
    const w = await setup();
    await w.linked(1);
    const { data } = await w.extra();
    const fields = toPublicExtraFields(data);
    expect(Object.keys(fields).sort()).toEqual(
      [
        'id',
        'date',
        'publishAt',
        'title',
        'artist',
        'album',
        'releaseYear',
        'description',
        'descriptionEn',
      ].sort(),
    );
    expect(JSON.stringify(fields)).not.toContain(ORDER.reason!);
    expect(await w.reader.getExtra(DATE, data.id)).toEqual(data);
    expect(await w.reader.getExtra(DATE, 'ext_noexiste00')).toBeNull();
    expect(await w.reader.getExtra(DATE, '../x')).toBeNull();
    expect(await w.reader.getExtra('2027-03-11', data.id)).toBeNull();
  });

  it('ordena por fecha, instante e id', async () => {
    const items = [
      { editionDate: '2027-03-10', publishAt: '2027-03-10T20:00:00Z', id: 'ext_aaaaaaaaaaaa' },
      { editionDate: '2027-03-10', publishAt: '2027-03-10T10:00:00Z', id: 'ext_zzzzzzzzzzzz' },
      { editionDate: '2027-03-09', publishAt: '2027-03-09T23:00:00Z', id: 'ext_mmmmmmmmmmmm' },
    ].map(
      (e) => ({ ...e, pk: 'EXTRA', date: `${e.editionDate}#${e.id}` }) as unknown as ExtraEdition,
    );
    const reader = createExtraReader({
      get: () => Promise.resolve(null),
      list: () => Promise.resolve(structuredClone(items) as never),
    });
    expect((await reader.listExtras()).map((e) => e.id)).toEqual([
      'ext_mmmmmmmmmmmm',
      'ext_zzzzzzzzzzzz',
      'ext_aaaaaaaaaaaa',
    ]);
  });
});

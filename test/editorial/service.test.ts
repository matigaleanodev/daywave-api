import { describe, expect, it } from 'vitest';
import { createCatalogService } from '../../src/catalog/service.ts';
import { EditorialError } from '../../src/editorial/service.ts';
import { EditorialConflictError } from '../../src/editorial/store.ts';
import { LegacyWriteBlockedError } from '../../src/tracks/legacy-guard.ts';
import { artist, NOTES, VERIFIED, work, world } from '../support/editorial.ts';

const code = (expected: string) => expect.objectContaining({ code: expected }) as unknown as Error;
const rules = async (promise: Promise<unknown>) => {
  const error = (await promise.then(
    () => undefined,
    (e: unknown) => e,
  )) as EditorialError;
  expect(error).toBeInstanceOf(EditorialError);
  return [...error.evaluation!.blocking, ...error.evaluation!.review].map((r) => r.code);
};
const DATE = '2027-02-01';

describe('aprobación y proyección pública', () => {
  it('aprueba, asigna y proyecta con el contrato público', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    const result = await w.service.assign(DATE, id);
    expect(result.publication).toEqual([{ date: DATE, published: true, pending: [] }]);
    const response = await w.publicGet(`/api/tracks/${DATE}`, new Date('2027-02-01T12:00:00Z'));
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body).data).toEqual({
      date: DATE,
      title: 'Tema 1',
      artist: 'Artista art_1',
      album: 'Disco 1',
      releaseYear: 1990,
      selectionCriterion: 'editorial',
      createdAt: '2026-12-12T12:00:00.000Z',
      description: NOTES.es,
      descriptionEn: NOTES.en,
    });
  });

  it('una propuesta pendiente nunca llega a lo público ni ocupa una fecha', async () => {
    const w = world([work(1)]);
    const { data } = await w.service.propose({ workId: 'wrk_1', notes: NOTES });
    await w.service.link('rec_1', VERIFIED);
    await expect(w.service.assign(DATE, data.id)).rejects.toEqual(code('RULE_VIOLATION'));
    expect(await w.projected()).toEqual([]);
    expect(await w.store.list('DAY')).toEqual([]);
    // Una orden rechazada no desactiva las cargas antiguas.
    expect(await w.store.get('CONFIG', 'editorial-model')).toBeNull();
  });

  it('sin las dos notas no queda aprobada (A-2)', async () => {
    const w = world([work(1)]);
    const { data } = await w.service.propose({ workId: 'wrk_1', notes: { es: NOTES.es } });
    const result = await w.service.approve(data.id);
    expect(result.warnings).toEqual(['falta la nota en en']);
    expect(result.data.state).toBe('candidate');
    expect(result.data.selection).toBeDefined();
    expect(result.data.notesApproval).toBeUndefined();
    await expect(w.service.assign(DATE, data.id)).rejects.toThrow(/notas no/);
  });

  it('sin enlace ocupa la fecha pero no se proyecta; el enlace la publica', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1, { link: false });
    const assigned = await w.service.assign(DATE, id);
    expect(assigned.publication?.[0]?.pending).toEqual(['sin-enlace-de-spotify']);
    expect(await w.projected()).toEqual([]);
    await w.service.link('rec_1', VERIFIED);
    expect(await w.projected()).toHaveLength(1);
  });

  it('cambiar la identificación no cambia identidad ni invalida la aprobación', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    await w.service.assign(DATE, id);
    const before = await w.projected();
    await w.service.link('rec_1', { identification: 'accepted', tolerate: ['other-version'] });
    expect(await w.projected()).toEqual(before);
    expect((await w.projected())[0]).toMatchObject({ workId: 'wrk_1', recordingId: 'rec_1' });
    expect((await w.service.show(id)).status).toBe('approved');
  });

  it('una fecha futura aprobada no se ve hasta que llega, tampoco el 1/1', async () => {
    const w = world([work(1)]);
    await w.service.assign('2027-01-01', await w.approved(1));
    const before = new Date('2026-12-31T09:59:59Z');
    const open = new Date('2026-12-31T10:00:00Z');
    const zone = { timezone: 'Pacific/Kiritimati' };
    expect((await w.publicGet('/api/tracks/2027-01-01', before, zone)).status).toBe(404);
    expect((await w.publicGet('/api/tracks', before, zone)).body).not.toContain('Tema 1');
    expect((await w.publicGet('/api/tracks/2027-01-01', open, zone)).status).toBe(200);
    expect((await w.publicGet('/api/tracks/2027-01-01', open)).status).toBe(404);
  });
});

describe('revisiones', () => {
  it('cambiar notas exige nueva aprobación y retira la proyección futura', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    await w.service.assign(DATE, id);
    const revised = await w.service.revise(id, { notes: { es: `${NOTES.es} Corregida.` } });
    expect(revised.data.revision).toBe(2);
    expect(await w.projected()).toEqual([]);
    await w.service.approve(id);
    expect((await w.projected())[0]?.description).toContain('Corregida');
  });

  it('rechaza una aprobación sobre una versión vieja', async () => {
    const w = world([work(1)]);
    const { data } = await w.service.propose({ workId: 'wrk_1', notes: NOTES });
    await w.service.revise(data.id, { rationale: 'otra' });
    await expect(w.service.approve(data.id, { expectedRevision: 1 })).rejects.toEqual(
      code('VERSION_CONFLICT'),
    );
  });

  it('una corrección del catálogo deja la aprobación vencida', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    await createCatalogService(w.catalog).correct('wrk_1', {
      field: 'year',
      value: '1991',
      source: 'contraportada',
      reason: 'error',
    });
    expect((await w.service.show(id)).status).toBe('stale');
    await expect(w.service.assign(DATE, id)).rejects.toThrow(/no está aprobada/);
  });

  it('las revisiones obligatorias se resuelven con una decisión explícita', async () => {
    const w = world([work(1, { genre: 'review' })]);
    const { data } = await w.service.propose({ workId: 'wrk_1', notes: NOTES });
    expect(data.state).toBe('review');
    await expect(w.service.approve(data.id)).rejects.toEqual(code('REVIEW_REQUIRED'));
    const result = await w.service.approve(data.id, { accept: ['genre'] });
    expect(result.data.selection?.acceptedReviews).toEqual(['genre']);
    expect((await w.service.assign(DATE, data.id)).data.entryId).toBe(data.id);
  });

  it('el género excluido y los datos faltantes no admiten aceptación', async () => {
    const w = world([work(1, { genre: 'rejected', album: null })]);
    const { data } = await w.service.propose({ workId: 'wrk_1', notes: NOTES });
    expect(await rules(w.service.approve(data.id, { accept: ['genre-excluded', 'data'] }))).toEqual(
      ['genre-excluded', 'data'],
    );
  });

  it('el sistema aprueba solo sin revisiones que resolver; las aceptaciones son de Mati', async () => {
    const w = world([work(1)]);
    const { data } = await w.service.propose({ workId: 'wrk_1', notes: NOTES });
    await expect(
      w.service.approve(data.id, { accept: ['genre'] }, { actor: 'system' }),
    ).rejects.toEqual(code('RULE_VIOLATION'));
    const approved = await w.service.approve(data.id, {}, { actor: 'system' });
    expect(approved.data.state).toBe('approved');
    expect(approved.data.selection?.actor).toBe('system');
  });

  it('rechazar no veta: la obra puede proponerse de nuevo', async () => {
    const w = world([work(1)]);
    const { data } = await w.service.propose({ workId: 'wrk_1', notes: NOTES });
    await w.service.reject(data.id, { reason: 'no encaja' });
    await expect(w.service.approve(data.id)).rejects.toEqual(code('RULE_VIOLATION'));
    await expect(w.approved(1)).resolves.toBeDefined();
  });
});

describe('fechas, reclamos y sustituciones', () => {
  it('no asigna dos ediciones a una fecha sin --replace', async () => {
    const w = world([work(1), work(2)]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    await w.service.assign(DATE, a);
    await expect(w.service.assign(DATE, b)).rejects.toEqual(code('DATE_TAKEN'));
  });

  it('impide la misma obra en el año, aun con otra grabación', async () => {
    const w = world([work(1)]);
    await w.service.assign(DATE, await w.approved(1));
    const { data } = await w.service.propose({
      workId: 'wrk_1',
      recordingId: 'rec_1b',
      notes: NOTES,
    });
    await w.service.approve(data.id);
    expect(await rules(w.service.assign('2027-06-01', data.id))).toContain('work-repeat');
    await expect(w.service.assign('2028-06-01', data.id)).resolves.toBeDefined();
    expect((await w.store.list('CLAIM')).map((c) => c.date)).toEqual([
      'work#2027#wrk_1',
      'work#2028#wrk_1',
    ]);
  });

  it('evalúa la ventana de artista contra fechas posteriores', async () => {
    const w = world([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    await w.service.assign('2027-03-20', await w.approved(1));
    const other = await w.approved(2);
    expect(await rules(w.service.assign('2027-03-01', other))).toEqual(['artist-window']);
    const result = await w.service.assign('2027-03-01', other, {
      exception: { kind: 'E-3', reason: 'decisión' },
    });
    expect(result.data.exception?.kind).toBe('E-3');
    expect(await w.service.history({ date: '2027-03-01' })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'assigned', exception: result.data.exception }),
      ]),
    );
  });

  it('sustituir libera el reclamo anterior y la obra vuelve a estar disponible', async () => {
    const w = world([work(1), work(2)]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    await w.service.assign(DATE, a);
    await w.service.assign(DATE, b, { replace: true });
    expect((await w.store.list('CLAIM')).map((c) => c.date)).toEqual(['work#2027#wrk_2']);
    expect((await w.projected())[0]?.title).toBe('Tema 2');
    expect((await w.service.show(a)).status).toBe('approved');
    await expect(w.service.assign('2027-05-01', a)).resolves.toBeDefined();
  });

  it('sustituye por otra grabación de la misma obra conservando un solo reclamo', async () => {
    const w = world([work(1)]);
    const first = await w.approved(1);
    await w.service.assign(DATE, first);
    const { data } = await w.service.propose({
      workId: 'wrk_1',
      recordingId: 'rec_1b',
      notes: NOTES,
    });
    await w.service.approve(data.id);
    await w.service.assign(DATE, data.id, { replace: true });
    expect((await w.store.list('CLAIM')).map((c) => c.data)).toEqual([
      { date: DATE, entryId: data.id },
    ]);
    expect((await w.store.list('ARTIST'))[0]?.data).toEqual({ dates: [DATE] });
  });

  it('mover actualiza fechas, reclamo y proyección, también entre años', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    await w.service.assign('2027-12-31', id);
    await w.service.assign('2028-01-15', id);
    expect((await w.projected()).map((t) => t.date)).toEqual(['2028-01-15']);
    expect((await w.store.list('CLAIM')).map((c) => c.date)).toEqual(['work#2028#wrk_1']);
    expect((await w.store.list('ARTIST'))[0]?.data).toEqual({ dates: ['2028-01-15'] });
  });

  it('las notas atadas a una fecha impiden moverla', async () => {
    const w = world([work(1)]);
    const { data } = await w.service.propose({ workId: 'wrk_1', notes: NOTES, dateBound: DATE });
    await w.service.approve(data.id);
    await w.service.assign(DATE, data.id);
    expect(await rules(w.service.assign('2027-04-01', data.id))).toEqual(['date-bound-notes']);
  });

  it('posponer libera todo y vuelve a candidata, sin señal negativa', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    await w.service.assign(DATE, id);
    const result = await w.service.postpone(DATE);
    expect(result.data.state).toBe('candidate');
    expect(await w.projected()).toEqual([]);
    expect(await w.store.list('CLAIM')).toEqual([]);
    expect(await w.store.list('VETO')).toEqual([]);
  });

  it('una fecha fijada exige override y solo de Mati', async () => {
    const w = world([work(1), work(2)]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    await w.service.assign(DATE, a);
    await w.service.setPinned(DATE, true);
    await expect(w.service.assign(DATE, b, { replace: true })).rejects.toEqual(code('PINNED'));
    await expect(w.service.postpone(DATE)).rejects.toEqual(code('PINNED'));
    await expect(w.service.assign('2027-04-01', a)).rejects.toEqual(code('PINNED'));
    await expect(
      w.service.assign(DATE, b, { replace: true, override: true }, { actor: 'system' }),
    ).rejects.toEqual(code('PINNED'));
    await expect(w.service.setPinned(DATE, false, { actor: 'system' })).rejects.toEqual(
      code('RULE_VIOLATION'),
    );
    const moved = await w.service.assign('2027-04-01', a, { override: true });
    expect(moved.data.pinned).toBe(true);
  });

  it('posponer y fijar con la entrada esperada no tocan otra que ocupe la fecha', async () => {
    const w = world([work(1), work(2)]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    await w.service.assign(DATE, b);
    await expect(w.service.postpone(DATE, { expectedEntryId: a })).rejects.toEqual(
      code('VERSION_CONFLICT'),
    );
    await expect(w.service.setPinned(DATE, true, {}, { expectedEntryId: a })).rejects.toEqual(
      code('VERSION_CONFLICT'),
    );
    expect((await w.service.calendar(DATE, DATE))[0]).toMatchObject({ entryId: b, pinned: false });
    await w.service.setPinned(DATE, true, {}, { expectedEntryId: b });
    await w.service.postpone(DATE, { expectedEntryId: b, override: true });
  });

  it('una edición visible no cambia de canción ni se mueve (D-8), pero admite corregir notas', async () => {
    const w = world([work(1), work(2)]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    await w.service.assign('2027-01-01', a);
    w.clock.now = new Date('2026-12-31T10:00:00Z');
    await expect(w.service.assign('2027-01-01', b, { replace: true })).rejects.toEqual(
      code('ALREADY_VISIBLE'),
    );
    await expect(w.service.postpone('2027-01-01')).rejects.toEqual(code('ALREADY_VISIBLE'));
    await expect(w.service.assign('2027-04-01', a)).rejects.toEqual(code('ALREADY_VISIBLE'));
    await expect(w.service.revise(a, { notes: { es: `${NOTES.es} Fe.` } })).rejects.toEqual(
      code('ALREADY_VISIBLE'),
    );
    await w.service.revise(a, { notes: { es: `${NOTES.es} Fe.` }, approve: true });
    expect((await w.projected())[0]?.description).toContain('Fe.');
  });
});

describe('vetos', () => {
  it('veta una obra programada, retira la futura y exige aprobar de nuevo al revocar', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    await w.service.assign(DATE, id);
    const veto = await w.service.setVeto('work', 'wrk_1', true, { reason: 'no va' });
    expect(veto.warnings).toEqual([`${DATE} queda comprometida`]);
    expect(await w.projected()).toEqual([]);
    expect(await rules(w.service.approve(id))).toEqual(['veto-work']);
    await w.service.setVeto('work', 'wrk_1', false, { reason: 'revisado' });
    expect((await w.service.show(id)).status).toBe('stale');
    expect(await w.projected()).toEqual([]);
    w.clock.now = new Date('2026-12-12T13:00:00Z');
    await w.service.approve(id);
    expect(await w.projected()).toHaveLength(1);
  });

  it('el veto de artista alcanza a sus canciones y no retira lo ya visible', async () => {
    const w = world([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    await w.service.assign('2027-01-01', await w.approved(1));
    const other = await w.approved(2);
    w.clock.now = new Date('2027-01-02T12:00:00Z');
    const veto = await w.service.setVeto('artist', 'art_x', true, { reason: 'no va' });
    expect(veto.warnings).toEqual(['2027-01-01 ya es visible: no se retira']);
    expect(await w.projected()).toHaveLength(1);
    expect(await rules(w.service.assign('2027-06-01', other))).toContain('veto-artist');
  });

  it('exige motivo', async () => {
    const w = world([work(1)]);
    await expect(w.service.setVeto('work', 'wrk_1', true)).rejects.toEqual(code('INVALID'));
  });
});

describe('identidad', () => {
  it('no permite retirar por fusión una obra con referencias editoriales', async () => {
    const w = world([work(1), work(2)]);
    await w.approved(1);
    const catalog = createCatalogService(w.catalog);
    await expect(catalog.merge('wrk_1', 'wrk_2', 'iguales')).rejects.toThrow(/referencias/);
    await expect(catalog.merge('wrk_2', 'wrk_1', 'iguales')).resolves.toBeDefined();
    await expect(w.service.propose({ workId: 'wrk_2' })).rejects.toThrow(/fusionada/);
  });

  it('un veto también bloquea la fusión que lo evadiría', async () => {
    const w = world([work(1), work(2)]);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'no va' });
    await expect(createCatalogService(w.catalog).merge('wrk_1', 'wrk_2', 'x')).rejects.toThrow(
      /referencias/,
    );
  });

  it('un cover con obra provisional y el mismo título pide revisión', async () => {
    const w = world([
      work(1, { title: 'Luz' }),
      work(2, { title: 'Luz', identity: 'provisional' }),
    ]);
    await w.service.assign(DATE, await w.approved(1));
    const cover = await w.approved(2);
    expect(await rules(w.service.assign('2027-06-01', cover))).toEqual(['title-collision:wrk_1']);
    await expect(
      w.service.assign('2027-06-01', cover, { accept: ['title-collision:wrk_1'] }),
    ).resolves.toBeDefined();
  });

  it('los artistas relacionados solo avisan', async () => {
    const w = world(
      [work(1), work(2)],
      [
        artist('art_1', { relations: [{ type: 'member', name: 'b', mbid: 'mb-2' }] }),
        artist('art_2', { mbid: { ...artist('x').name, value: 'mb-2' } }),
      ],
    );
    await w.service.assign(DATE, await w.approved(1));
    const result = await w.service.assign('2027-02-03', await w.approved(2));
    expect(result.evaluation?.warnings.map((r) => r.code)).toEqual(['F-2']);
  });
});

describe('idempotencia, concurrencia y fallos', () => {
  it('repetir una orden no duplica entradas ni historial', async () => {
    const w = world([work(1)]);
    const order = { requestId: 'orden-1' };
    const first = await w.service.propose({ workId: 'wrk_1' }, order);
    const second = await w.service.propose({ workId: 'wrk_1' }, order);
    expect(second.replayed).toBe(true);
    expect(second.data.id).toBe(first.data.id);
    expect(await w.store.list('ENTRY')).toHaveLength(1);
    expect(await w.service.history()).toHaveLength(1);
    await expect(w.service.propose({ workId: 'wrk_1', rationale: 'x' }, order)).rejects.toEqual(
      code('REQUEST_REUSED'),
    );
  });

  it('repetir una asignación ya guardada devuelve el resultado anterior', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    const order = { requestId: 'asignar-1' };
    await w.service.assign(DATE, id, {}, order);
    const events = (await w.service.history()).length;
    expect((await w.service.assign(DATE, id, {}, order)).replayed).toBe(true);
    expect(await w.service.history()).toHaveLength(events);
  });

  it('dry-run evalúa sin escribir', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    const before = w.store.snapshot();
    const result = await w.service.assign(DATE, id, {}, { dryRun: true });
    expect(result.publication?.[0]?.published).toBe(true);
    expect(w.store.snapshot()).toEqual(before);
  });

  it('dos asignaciones a la misma fecha: gana una', async () => {
    const w = world([work(1), work(2)]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    const results = await Promise.allSettled([
      w.service.assign(DATE, a),
      w.service.assign(DATE, b),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await w.store.list('CLAIM')).toHaveLength(1);
    expect(await w.projected()).toHaveLength(1);
  });

  it('la misma obra en dos fechas a la vez: gana una', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    const { data } = await w.service.propose({
      workId: 'wrk_1',
      recordingId: 'rec_1b',
      notes: NOTES,
    });
    await w.service.approve(data.id);
    await w.service.link('rec_1b', VERIFIED);
    const results = await Promise.allSettled([
      w.service.assign('2027-02-01', id),
      w.service.assign('2027-09-01', data.id),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await w.projected()).toHaveLength(1);
  });

  it('el mismo artista a la vez dentro de la ventana: gana una', async () => {
    const w = world([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    const results = await Promise.allSettled([
      w.service.assign('2027-02-01', a),
      w.service.assign('2027-02-05', b),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('veto y asignación simultáneos nunca dejan publicada una obra vetada', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    await Promise.allSettled([
      w.service.assign(DATE, id),
      w.service.setVeto('work', 'wrk_1', true, { reason: 'no va' }),
    ]);
    expect(await w.projected()).toEqual([]);
  });

  it('un fallo de la transacción no deja nada a medias', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    await w.service.assign('2027-05-01', id);
    const before = w.store.snapshot();
    const transact = w.store.transact.bind(w.store);
    w.store.transact = () => Promise.reject(new Error('sin red'));
    await expect(w.service.assign(DATE, id)).rejects.toThrow('sin red');
    w.store.transact = transact;
    expect(w.store.snapshot()).toEqual(before);
  });

  it('una primera asignación que falla no activa el modelo', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    const marker = () => w.store.get('CONFIG', 'editorial-model');
    const transact = w.store.transact.bind(w.store);
    w.store.transact = () => Promise.reject(new Error('sin red'));
    await expect(w.service.assign(DATE, id)).rejects.toThrow('sin red');
    w.store.transact = () => Promise.reject(new EditorialConflictError('siempre'));
    await expect(w.service.assign(DATE, id)).rejects.toEqual(code('VERSION_CONFLICT'));
    w.store.transact = transact;
    await expect(w.service.assign(DATE, 'no-existe')).rejects.toEqual(code('NOT_FOUND'));
    await w.service.assign(DATE, id, {}, { dryRun: true });
    expect(await marker()).toBeNull();
    await w.service.assign(DATE, id);
    expect(await marker()).not.toBeNull();
  });

  it('una carga antigua simultánea con la primera asignación la frena', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    const list = w.store.list.bind(w.store);
    let raced = false;
    w.store.list = async (pk, range) => {
      const items = await list(pk, range);
      if (pk === 'TRACK' && !raced) {
        raced = true;
        await w.store.transact([
          { type: 'put', item: { pk: 'TRACK', date: '2027-02-03', title: 'Vieja' } },
          { type: 'put', item: { pk: 'CONFIG', date: 'legacy-writes', version: 7 } },
        ]);
      }
      return items;
    };
    expect(await rules(w.service.assign(DATE, id))).toEqual(['unadopted']);
    expect(await w.store.get('CONFIG', 'editorial-model')).toBeNull();
  });

  it('el bloqueo de escrituras antiguas queda con la primera asignación', async () => {
    const w = world([work(1)]);
    await w.service.assign(DATE, await w.approved(1));
    expect(await w.store.get('CONFIG', 'editorial-model')).not.toBeNull();
    expect(new LegacyWriteBlockedError().message).toContain('editorial');
  });

  it('una carga antigua sin adoptar impide asignar y no se toca', async () => {
    const w = world([work(1)]);
    const legacy = { pk: 'TRACK', date: '2027-01-05', title: 'Vieja' };
    await w.store.transact([{ type: 'put', item: legacy, expect: 'absent' }]);
    const id = await w.approved(1);
    expect(await rules(w.service.assign(DATE, id))).toEqual(['unadopted']);
    expect(await rules(w.service.assign('2027-01-05', id))).toEqual(['unadopted']);
    expect(await w.store.get('TRACK', '2027-01-05')).toEqual(legacy);
  });
});

describe('listados que se cruzan con otra asignación (falso «sin adoptar»)', () => {
  /**
   * Entre la lectura de días de `neighbours` y la de proyecciones, `concurrent` termina una orden:
   * su `TRACK` aparece y su `DAY` no. Hasta `times` cruces, uno por lectura de días con rango.
   */
  function raceAfterDayList(
    w: ReturnType<typeof world>,
    concurrent: (round: number) => Promise<unknown>,
    times = 1,
  ) {
    const list = w.store.list.bind(w.store);
    let round = 0;
    let inside = false;
    w.store.list = async (pk, range) => {
      const items = await list(pk, range);
      if (pk === 'DAY' && range && round < times && !inside) {
        round += 1;
        inside = true;
        try {
          await concurrent(round);
        } finally {
          inside = false;
        }
      }
      return items;
    };
    return () => round;
  }

  const assignedEvents = async (w: ReturnType<typeof world>) =>
    (await w.service.history())
      .filter((e) => e.action === 'assigned')
      .map((e) => e.date)
      .sort();

  it('la primera activación con otra asignación simultánea no da un falso «sin adoptar»', async () => {
    const w = world([work(1), work(2)]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    raceAfterDayList(w, () => w.service.assign('2027-02-10', b));
    const result = await w.service.assign(DATE, a);
    expect(result.data.entryId).toBe(a);
    expect((await w.projected()).map((t) => t.date)).toEqual([DATE, '2027-02-10']);
    expect(await w.store.get('CONFIG', 'editorial-model')).not.toBeNull();
    expect(await assignedEvents(w)).toEqual([DATE, '2027-02-10']);
    expect(await w.store.list('CLAIM')).toHaveLength(2);
  });

  it('con el modelo activo, fechas distintas a la vez terminan las dos sin duplicar', async () => {
    const w = world([work(1), work(2), work(3)]);
    const [a, b, c] = [await w.approved(1), await w.approved(2), await w.approved(3)];
    await w.service.assign('2027-06-01', c);
    raceAfterDayList(w, () => w.service.assign('2027-02-10', b));
    await w.service.assign(DATE, a, {}, { requestId: 'asignar-a' });
    expect((await w.projected()).map((t) => t.date)).toEqual([DATE, '2027-02-10', '2027-06-01']);
    expect(await assignedEvents(w)).toEqual([DATE, '2027-02-10', '2027-06-01']);
    // El reintento interno no deja la orden a medias: repetirla es una repetición sin efectos.
    expect((await w.service.assign(DATE, a, {}, { requestId: 'asignar-a' })).replayed).toBe(true);
    expect(await assignedEvents(w)).toHaveLength(3);
  });

  it('la misma fecha tomada mientras se listaba se informa como ocupada, no «sin adoptar»', async () => {
    const w = world([work(1), work(2)]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    raceAfterDayList(w, () => w.service.assign(DATE, b));
    await expect(w.service.assign(DATE, a)).rejects.toEqual(code('DATE_TAKEN'));
    expect((await w.projected()).map((t) => t.title)).toEqual(['Tema 2']);
  });

  it('la misma obra tomada en otra fecha mientras se listaba se informa por su reclamo', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    const { data } = await w.service.propose({
      workId: 'wrk_1',
      recordingId: 'rec_1b',
      notes: NOTES,
    });
    await w.service.approve(data.id);
    await w.service.link('rec_1b', VERIFIED);
    raceAfterDayList(w, () => w.service.assign('2027-09-01', data.id));
    const error = (await w.service.assign(DATE, id).catch((e: unknown) => e)) as EditorialError;
    expect(error.code).toBe('RULE_VIOLATION');
    expect(error.message).toContain('D-1 la obra ya ocupa 2027-09-01');
    expect(await w.projected()).toHaveLength(1);
    expect(await w.store.list('CLAIM')).toHaveLength(1);
  });

  it('una carga antigua real sigue bloqueando aunque además se cruce otra asignación', async () => {
    const w = world([work(1), work(2)]);
    // Fuera del año pero dentro de la ventana de 2027-01-05; no afecta a 2027-03-10.
    const legacy = { pk: 'TRACK', date: '2026-12-20', title: 'Vieja' };
    await w.store.transact([{ type: 'put', item: legacy, expect: 'absent' }]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    raceAfterDayList(w, () => w.service.assign('2027-03-10', b));
    const error = (await w.service
      .assign('2027-01-05', a)
      .catch((e: unknown) => e)) as EditorialError;
    expect(error.code).toBe('RULE_VIOLATION');
    expect(error.message).toContain('sin adoptar: 2026-12-20');
    expect(error.message).not.toContain('2027-03-10');
    expect((await w.projected()).map((t) => t.date)).toEqual(['2026-12-20', '2027-03-10']);
    expect(await w.store.get('TRACK', '2026-12-20')).toEqual(legacy);
  });

  it('aunque cada intento se cruce con otra asignación, termina sin «sin adoptar»', async () => {
    const w = world([1, 2, 3, 4, 5, 6, 7, 8].map((n) => work(n)));
    const id = await w.approved(1);
    const others: string[] = [];
    for (const n of [2, 3, 4, 5, 6, 7, 8]) others.push(await w.approved(n));
    const rounds = raceAfterDayList(
      w,
      (round) => w.service.assign(`2027-0${round + 2}-15`, others[round - 1]!),
      others.length,
    );
    await w.service.assign(DATE, id);
    // La primera vuelta choca por la activación simultánea; la segunda se confirma.
    expect(rounds()).toBe(2);
    expect((await w.projected()).map((t) => t.date)).toEqual([DATE, '2027-03-15', '2027-04-15']);
  });

  it('why no informa «sin adoptar» si se cruza otra asignación', async () => {
    const w = world([work(1), work(2)]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    await w.service.assign(DATE, a);
    raceAfterDayList(w, () => w.service.assign('2027-02-10', b));
    const result = await w.service.why(DATE);
    expect('evaluation' in result && result.evaluation.blocking).toEqual([]);
  });
});

describe('regresiones de la revisión', () => {
  const correct = (w: ReturnType<typeof world>, field: 'year' | 'genre', value: string) =>
    createCatalogService(w.catalog).correct('wrk_1', {
      field,
      value,
      source: 'prueba',
      reason: 'corrección',
    });

  it('una corrección del catálogo retira lo programado al revalidar, no lo visible', async () => {
    const w = world([work(1), work(2)]);
    await w.service.assign('2027-01-01', await w.approved(2));
    await w.service.assign(DATE, await w.approved(1));
    w.clock.now = new Date('2027-01-02T12:00:00Z');
    await correct(w, 'genre', 'rejected');
    const result = await w.service.revalidate();
    expect(result.data).toEqual([DATE]);
    expect(result.warnings[0]).toContain('genero-excluido');
    expect((await w.projected()).map((t) => t.date)).toEqual(['2027-01-01']);
  });

  it('un caso nuevo en el catálogo vence la aprobación', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    const current = (await w.catalog.getWork('wrk_1'))!;
    await w.catalog.commit({
      works: [{ ...current, confidence: 'low', version: current.version + 1 }],
    });
    expect((await w.service.show(id)).status).toBe('stale');
  });

  it('lo aceptado sobre datos anteriores no se hereda', async () => {
    const w = world([work(1, { genre: 'review' })]);
    const { data } = await w.service.propose({ workId: 'wrk_1', notes: NOTES });
    await w.service.approve(data.id, { accept: ['genre'] });
    await correct(w, 'year', '1991');
    await expect(w.service.approve(data.id)).rejects.toEqual(code('REVIEW_REQUIRED'));
  });

  it('enlace y asignación simultáneos no dejan la proyección con el enlace viejo', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    const list = w.store.list.bind(w.store);
    let raced = false;
    w.store.list = async (pk, range) => {
      const items = await list(pk, range);
      if (pk === 'ENTRY' && !raced) {
        raced = true;
        await w.service.assign(DATE, id);
      }
      return items;
    };
    await w.service.link('rec_1', { identification: 'accepted', tolerate: ['title-mismatch'] });
    expect((await w.projected())[0]).toMatchObject({ date: DATE, recordingId: 'rec_1' });
  });

  it('una fecha pasada que nunca se publicó puede completarse o cambiar', async () => {
    const w = world([work(1), work(2)]);
    const [a, b] = [await w.approved(1), await w.approved(2)];
    await w.service.assign(DATE, a);
    await w.service.setVeto('work', 'wrk_1', true, { reason: 'no va' });
    w.clock.now = new Date('2027-02-01T12:00:00Z');
    await w.service.assign(DATE, b, { replace: true });
    expect((await w.projected())[0]?.title).toBe('Tema 2');
  });

  it.each(['replace', 'move', 'postpone'] as const)(
    'preserva la edición publicada si %s se inició antes del umbral pero confirma después',
    async (operation) => {
      const w = world([work(1), work(2)]);
      const [original, replacement] = [await w.approved(1), await w.approved(2)];
      const date = '2027-01-01';
      await w.service.assign(date, original);
      const previous = w.store.snapshot();
      w.clock.now = new Date('2026-12-31T09:59:59Z');
      const get = w.store.get.bind(w.store);
      w.store.get = async (pk, key) => {
        const item = await get(pk, key);
        if (pk.startsWith('EVENT#')) w.clock.now = new Date('2026-12-31T10:00:00Z');
        return item;
      };
      const execute = {
        replace: () => w.service.assign(date, replacement, { replace: true }),
        move: () => w.service.assign(DATE, original),
        postpone: () => w.service.postpone(date),
      }[operation]!;
      await expect(execute()).rejects.toEqual(code('ALREADY_VISIBLE'));
      expect(w.store.snapshot()).toEqual(previous);
    },
  );

  it('cambiar la identificación de una edición visible no altera lo que se ve', async () => {
    // La proyección solo lleva datos editoriales propios; el cambio exige override y motivo
    // porque las tolerancias pueden cambiar qué pista se resuelve al reproducir.
    const w = world([work(1)]);
    await w.service.assign('2027-01-01', await w.approved(1));
    w.clock.now = new Date('2027-01-02T12:00:00Z');
    const shown = await w.projected();
    await w.service.link(
      'rec_1',
      { identification: 'accepted', tolerate: ['duration-unknown'] },
      { reason: 'duración desconocida aprobada' },
      { override: true },
    );
    expect(await w.projected()).toEqual(shown);
  });

  it('dos obras con igual título y artista piden revisión', async () => {
    const w = world([
      work(1, { title: 'Luz', artistId: 'art_x' }),
      work(2, { title: 'Luz', artistId: 'art_x' }),
    ]);
    await w.service.assign(DATE, await w.approved(1));
    expect(await rules(w.service.assign('2027-06-01', await w.approved(2)))).toEqual([
      'title-collision:wrk_1',
    ]);
  });

  it('superar una transacción no se informa como conflicto de concurrencia', async () => {
    const w = world([work(1)]);
    const writes = Array.from({ length: 101 }, (_, i) => ({
      type: 'put' as const,
      item: { pk: 'X', date: String(i) },
    }));
    await expect(w.store.transact(writes)).rejects.toThrow('supera una transacción');
  });
});

describe('calendario de un mes', () => {
  /** Treinta ediciones de enero asignadas y publicadas. */
  async function month(artistOf: (n: number) => string = (n) => `art_${n}`) {
    const works = Array.from({ length: 30 }, (_, i) => work(i + 1, { artistId: artistOf(i + 1) }));
    const w = world(works);
    for (let n = 1; n <= 30; n += 1) {
      const date = `2027-01-${String(n).padStart(2, '0')}` as const;
      await w.service.assign(date, await w.approved(n), {
        exception: { kind: 'E-3', reason: 'prueba' },
      });
    }
    return w;
  }

  it('revalida todas las fechas y retira la corregida', async () => {
    const w = await month();
    await createCatalogService(w.catalog).correct('wrk_20', {
      field: 'genre',
      value: 'rejected',
      source: 'prueba',
      reason: 'corrección',
    });
    const result = await w.service.revalidate();
    expect(result.data).toHaveLength(30);
    expect(await w.projected()).toHaveLength(29);
  });

  it('un veto de artista con muchas fechas se guarda y las retira', async () => {
    const w = await month(() => 'art_x');
    const result = await w.service.setVeto('artist', 'art_x', true, { reason: 'no va' });
    expect(result.publication).toHaveLength(30);
    expect(await w.projected()).toEqual([]);
  });
});

describe('consultas', () => {
  it('calendario, motivo e historial reconstruyen lo ocurrido', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1);
    await w.service.assign(DATE, id, {}, { reason: 'apertura de febrero' });
    expect(await w.service.calendar('2027-02-01', '2027-02-28')).toEqual([
      expect.objectContaining({
        date: DATE,
        entryId: id,
        approvals: 'approved',
        projected: true,
        visible: false,
      }),
    ]);
    const why = (await w.service.why(DATE)) as Extract<
      Awaited<ReturnType<typeof w.service.why>>,
      { evaluation: unknown }
    >;
    expect(why.evaluation?.blocking).toEqual([]);
    expect(why.approval?.revision).toBe(1);
    expect((await w.service.history({ entryId: id })).map((e) => e.action)).toEqual([
      'proposed',
      'approved',
      'assigned',
    ]);
    expect((await w.service.history({ date: DATE })).map((e) => e.action).sort()).toEqual([
      'assigned',
      'published',
    ]);
  });
});

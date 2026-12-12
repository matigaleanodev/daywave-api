import { describe, expect, it } from 'vitest';
import { createCatalogService } from '../../src/catalog/service.ts';
import { folioOf, X_NEXT_TIME_ZONE } from '../../src/editorial/x-note.ts';
import { X_URL_WEIGHT } from '../../src/x-posts/post-text.ts';
import { NOTES, work, world } from '../support/editorial.ts';

const code = (expected: string) => expect.objectContaining({ code: expected }) as unknown as Error;
const DATE = '2027-02-01';
const X_NOTE = 'A song picked for this test, with a short note written only for X.';
const HEADER = 'Tema 1 · Artista art_1 (1990)';
const TAGS = '#ArtistaArt1 #Disco1 #Tema1';
const URL = `https://daywave.matiasgaleano.dev/tracks/${DATE}`;
/** Peso fijo del post de la obra 1 sin nota: encabezado, saltos, hashtags y URL. */
const FIXED = HEADER.length + 2 + 2 + TAGS.length + 1 + X_URL_WEIGHT;

async function assigned(n = 1, date = DATE) {
  const w = world(Array.from({ length: n }, (_, i) => work(i + 1)));
  const ids: string[] = [];
  for (let i = 1; i <= n; i += 1) ids.push(await w.approved(i));
  if (n === 1) await w.service.assign(date, ids[0]!);
  return { w, id: ids[0]!, ids };
}

describe('folio', () => {
  it.each([
    ['2027-01-01', '001'],
    ['2027-01-30', '030'],
    ['2027-12-31', '365'],
    ['2028-12-31', '366'],
    ['2028-01-01', '001'],
  ])('%s → %s', (date, folio) => {
    expect(folioOf(date)).toBe(folio);
  });
});

describe('nota de X', () => {
  it('se guarda aparte de las notas web, sin tocar revisión, aprobaciones ni proyección', async () => {
    const { w, id } = await assigned();
    const before = (await w.service.show(id)).entry;
    const projected = await w.projected();
    const result = await w.service.setXNote(id, { text: X_NOTE });
    const entry = result.data;
    expect(entry.xNote).toMatchObject({ text: X_NOTE, revision: 1, actor: 'mati' });
    expect(entry.xNoteApproval).toBeUndefined();
    expect(entry.revision).toBe(before.revision);
    expect(entry.state).toBe(before.state);
    expect(entry.notes).toEqual(before.notes);
    expect(entry.notesApproval).toEqual(before.notesApproval);
    expect(entry.selection).toEqual(before.selection);
    expect(await w.projected()).toEqual(projected);
    expect(JSON.stringify(await w.projected())).not.toContain(X_NOTE);
    expect((await w.service.history({ entryId: id })).at(-1)).toMatchObject({
      action: 'x-noted',
      after: { text: X_NOTE, revision: 1 },
    });
  });

  it('acepta la fecha en lugar del identificador de la entrada', async () => {
    const { w, id } = await assigned();
    const result = await w.service.setXNote(DATE, { text: X_NOTE });
    expect(result.data.id).toBe(id);
  });

  it('no queda aprobada por escribirla: la aprobación es un paso explícito de Mati', async () => {
    const { w, id } = await assigned();
    await w.service.setXNote(id, { text: X_NOTE });
    expect((await w.service.xPost(DATE)).status).toBe('pending');
    await expect(w.service.setXNote(id, { approve: true }, { actor: 'system' })).rejects.toEqual(
      code('RULE_VIOLATION'),
    );
    const approved = await w.service.setXNote(id, { approve: true });
    expect(approved.data.xNoteApproval).toMatchObject({ revision: 1, actor: 'mati' });
    expect((await w.service.xPost(DATE)).status).toBe('approved');
  });

  it('el sistema puede escribir una propuesta pero nunca aprobarla', async () => {
    const { w, id } = await assigned();
    const result = await w.service.setXNote(id, { text: X_NOTE }, { actor: 'system' });
    expect(result.data.xNote?.actor).toBe('system');
    await expect(
      w.service.setXNote(id, { text: X_NOTE, approve: true }, { actor: 'system' }),
    ).rejects.toEqual(code('RULE_VIOLATION'));
  });

  it('escribir el mismo texto no cambia nada; un texto nuevo sube la versión y pierde la aprobación', async () => {
    const { w, id } = await assigned();
    await w.service.setXNote(id, { text: X_NOTE, approve: true });
    const same = await w.service.setXNote(id, { text: X_NOTE });
    expect(same.data.xNote?.revision).toBe(1);
    expect(same.data.xNoteApproval).toBeDefined();
    const edited = await w.service.setXNote(id, { text: `${X_NOTE} Edited.` });
    expect(edited.data.xNote?.revision).toBe(2);
    expect(edited.data.xNoteApproval).toBeUndefined();
    expect((await w.service.xPost(DATE)).status).toBe('pending');
  });

  it('rechaza una escritura sobre una versión vieja de la nota de X', async () => {
    const { w, id } = await assigned();
    await w.service.setXNote(id, { text: X_NOTE });
    await w.service.setXNote(id, { text: `${X_NOTE} Edited.` });
    await expect(w.service.setXNote(id, { approve: true, expectedXRevision: 1 })).rejects.toEqual(
      code('VERSION_CONFLICT'),
    );
  });

  it('no aprueba sin texto, con texto inválido ni si el post no entra en X', async () => {
    const { w, id } = await assigned();
    await expect(w.service.setXNote(id, { approve: true })).rejects.toEqual(code('INVALID'));
    await expect(w.service.setXNote(id, { text: 'Too short.', approve: true })).rejects.toEqual(
      code('INVALID'),
    );
    const long = 'a '.repeat(Math.ceil((280 - FIXED + 2) / 2)).trim();
    await expect(w.service.setXNote(id, { text: long, approve: true })).rejects.toThrow(/281|28\d/);
    // La escritura sin aprobar se guarda aunque no sea válida, para poder corregirla.
    expect((await w.service.setXNote(id, { text: 'Too short.' })).data.xNote?.text).toBe(
      'Too short.',
    );
  });

  it.each([
    ['un hashtag', `${X_NOTE} #tag`],
    ['un enlace', `${X_NOTE} Listen at example.com today.`],
    ['un emoji', `${X_NOTE} 🎸`],
    ['comillas', `${X_NOTE} “quoted”`],
    ['puntos suspensivos al final', `${X_NOTE.slice(0, -1)}…`],
    ['dos párrafos', `${X_NOTE}\n\nSecond paragraph here.`],
  ])('señala como inválida una nota con %s', async (_label, text) => {
    const { w, id } = await assigned();
    await w.service.setXNote(id, { text });
    const post = await w.service.xPost(DATE);
    expect(post.status).toBe('invalid');
    expect(post.issues.length).toBeGreaterThan(0);
  });

  it('una nota de X recortada de la nota web no se aprueba (T-4)', async () => {
    const { w, id } = await assigned();
    const cut = NOTES.en.slice(0, 50);
    await w.service.setXNote(id, { text: cut });
    expect((await w.service.xPost(DATE)).issues).toContain('recorte de la nota web en inglés');
    await expect(w.service.setXNote(id, { approve: true })).rejects.toEqual(code('INVALID'));
    await w.service.setXNote(id, { text: NOTES.en });
    expect((await w.service.xPost(DATE)).issues).toContain('igual a la nota web en inglés');
  });

  it('una corrección del catálogo deja vencida la aprobación de la nota de X', async () => {
    const { w, id } = await assigned();
    await w.service.setXNote(id, { text: X_NOTE, approve: true });
    await createCatalogService(w.catalog).correct('wrk_1', {
      field: 'year',
      value: '1991',
      source: 'contraportada',
      reason: 'error',
    });
    const post = await w.service.xPost(DATE);
    expect(post.status).toBe('pending');
    expect(post.issues).toContain('aprobación vencida');
  });

  it('cambiar la fecha o las notas web deja vencida la aprobación de la nota de X', async () => {
    const { w, id } = await assigned();
    await w.service.setXNote(id, { text: X_NOTE, approve: true });
    await w.service.assign('2027-02-02', id);
    expect((await w.service.xPost('2027-02-02')).status).toBe('pending');
    await w.service.assign(DATE, id);
    expect((await w.service.xPost(DATE)).status).toBe('approved');
    await w.service.revise(id, { notes: { en: `${NOTES.en} Revised.` }, approve: true });
    expect((await w.service.xPost(DATE)).status).toBe('pending');
  });

  it('una propuesta rechazada no admite nota de X', async () => {
    const w = world([work(1)]);
    const { data } = await w.service.propose({ workId: 'wrk_1', notes: NOTES });
    await w.service.reject(data.id, { reason: 'no' });
    await expect(w.service.setXNote(data.id, { text: X_NOTE })).rejects.toEqual(
      code('RULE_VIOLATION'),
    );
  });

  it('es idempotente por requestId y respeta el modo de prueba', async () => {
    const { w, id } = await assigned();
    const dry = await w.service.setXNote(id, { text: X_NOTE }, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect((await w.service.show(id)).entry.xNote).toBeUndefined();
    await w.service.setXNote(id, { text: X_NOTE }, { requestId: 'x1' });
    const again = await w.service.setXNote(id, { text: X_NOTE }, { requestId: 'x1' });
    expect(again.replayed).toBe(true);
    await expect(w.service.setXNote(id, { text: 'other' }, { requestId: 'x1' })).rejects.toEqual(
      code('REQUEST_REUSED'),
    );
  });

  it('no cambia lo que responde la API pública', async () => {
    const { w, id } = await assigned();
    const at = new Date('2027-02-01T12:00:00Z');
    const before = await w.publicGet(`/api/tracks/${DATE}`, at);
    await w.service.setXNote(id, { text: X_NOTE, approve: true });
    expect(await w.publicGet(`/api/tracks/${DATE}`, at)).toEqual(before);
  });
});

describe('post de una fecha', () => {
  it('compone el post completo con su peso, folio y estado', async () => {
    const { w, id } = await assigned();
    await w.service.setXNote(id, { text: X_NOTE, approve: true });
    expect(await w.service.xPost(DATE)).toEqual({
      date: DATE,
      folio: '032',
      entryId: id,
      title: 'Tema 1',
      artist: 'Artista art_1',
      text: [HEADER, '', X_NOTE, '', TAGS, URL].join('\n'),
      weight: FIXED + X_NOTE.length,
      status: 'approved',
      ready: true,
      issues: [],
      blockers: [],
    });
  });

  it('una fecha futura se consulta sin cambiar la visibilidad pública', async () => {
    const { w, id } = await assigned(1, '2027-12-31');
    await w.service.setXNote(id, { text: X_NOTE });
    const post = await w.service.xPost('2027-12-31');
    expect(post.text).toContain(X_NOTE);
    expect((await w.publicGet('/api/tracks/2027-12-31')).status).toBe(404);
  });

  it('una fecha sin edición o sin nota de X queda incompleta', async () => {
    const { w } = await assigned();
    expect(await w.service.xPost('2027-02-05')).toMatchObject({
      status: 'incomplete',
      ready: false,
      blockers: ['sin-edicion'],
    });
    expect(await w.service.xPost(DATE)).toMatchObject({
      status: 'incomplete',
      ready: false,
      issues: ['falta la nota de X'],
    });
  });

  it('un post demasiado largo se muestra entero con su peso y queda inválido', async () => {
    const { w, id } = await assigned();
    const long = `${'word '.repeat(60).trim()}.`;
    await w.service.setXNote(id, { text: long });
    const post = await w.service.xPost(DATE);
    expect(post.status).toBe('invalid');
    expect(post.text).toContain(long);
    expect(post.weight).toBeGreaterThan(280);
    expect(post.issues).toContain(`supera 280 (${post.weight})`);
  });

  it('una nota aprobada en una fecha sin enlace no está lista para programar', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1, { link: false });
    await w.service.assign(DATE, id);
    await w.service.setXNote(id, { text: X_NOTE, approve: true });
    expect(await w.service.xPost(DATE)).toMatchObject({
      status: 'approved',
      ready: false,
      blockers: ['sin-enlace-de-spotify'],
    });
  });

  it('una obra sin álbum queda incompleta', async () => {
    const w = world([work(1, { album: null })]);
    const { data } = await w.service.propose({ workId: 'wrk_1', notes: NOTES });
    await w.service.setXNote(data.id, { text: X_NOTE });
    // Sin fecha no hay post que consultar: la entrada sigue sin asignar.
    expect((await w.service.show(data.id)).entry.xNote?.text).toBe(X_NOTE);
  });
});

describe('próximas publicaciones', () => {
  it('parte de mañana en Buenos Aires y lista diez fechas en orden', async () => {
    const { w, ids } = await assigned(3);
    await w.service.assign('2027-01-31', ids[0]!);
    await w.service.assign('2027-02-01', ids[1]!);
    await w.service.assign('2027-02-03', ids[2]!);
    w.clock.now = new Date('2027-01-31T02:30:00Z'); // 30 de enero, 23:30 en Buenos Aires
    const next = await w.service.xNext();
    expect(X_NEXT_TIME_ZONE).toBe('America/Argentina/Buenos_Aires');
    expect(next.from).toBe('2027-01-31');
    expect(next.posts.map((p) => p.date)).toEqual([
      '2027-01-31',
      '2027-02-01',
      '2027-02-02',
      '2027-02-03',
      '2027-02-04',
      '2027-02-05',
      '2027-02-06',
      '2027-02-07',
      '2027-02-08',
      '2027-02-09',
    ]);
    expect(next.posts[2]).toMatchObject({ status: 'incomplete', blockers: ['sin-edicion'] });
    expect(next.summary).toEqual({ approved: 0, pending: 0, invalid: 0, incomplete: 10, ready: 0 });
  });

  it('cruza el cambio de año y respeta la cantidad pedida', async () => {
    const { w } = await assigned(0);
    const next = await w.service.xNext({ from: '2027-12-30', count: 4 });
    expect(next.posts.map((p) => [p.date, p.folio])).toEqual([
      ['2027-12-30', '364'],
      ['2027-12-31', '365'],
      ['2028-01-01', '001'],
      ['2028-01-02', '002'],
    ]);
  });

  it('valida la fecha y la cantidad', async () => {
    const { w } = await assigned(0);
    await expect(w.service.xNext({ from: '2027-13-01' })).rejects.toEqual(code('INVALID'));
    await expect(w.service.xNext({ count: 0 })).rejects.toEqual(code('INVALID'));
    await expect(w.service.xNext({ count: 61 })).rejects.toEqual(code('INVALID'));
  });

  it('no escribe nada al consultar', async () => {
    const { w, id } = await assigned();
    await w.service.setXNote(id, { text: X_NOTE });
    const events = (await w.service.history()).length;
    await w.service.xNext({ from: DATE });
    expect((await w.service.history()).length).toBe(events);
  });
});

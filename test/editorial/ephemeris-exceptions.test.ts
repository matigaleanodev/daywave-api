/**
 * E-1 y E-2 contrastadas con el registro de efemérides (sesión 08, política 1.2 §4 y §5). Una
 * etiqueta o un texto libre no alcanzan: la excepción nombra una efeméride registrada y el
 * servicio arma la evidencia desde ella.
 */
import { describe, expect, it } from 'vitest';
import { EditorialError } from '../../src/editorial/service.ts';
import type { EditorialStore } from '../../src/editorial/store.ts';
import { makeSource } from '../support/ephemeris.ts';
import { seedEphemeris, verifiedEphemeris } from '../support/ephemeris-editorial.ts';
import { work, world } from '../support/editorial.ts';

const DATE = '2027-05-21';
const NEAR = '2027-05-11';

const code = (expected: string) =>
  expect.objectContaining({ code: expected }) as unknown as EditorialError;

/** Dos obras del mismo artista: la segunda en `DATE` choca con D-2 por la primera en `NEAR`. */
async function nearby() {
  const w = world([work(1, { artistId: 'art_x' }), work(2, { artistId: 'art_x' })]);
  await w.service.assign(NEAR, await w.approved(1));
  const candidate = await w.approved(2);
  return { ...w, candidate };
}

const e1 = (ephemerisId?: string) => ({
  kind: 'E-1' as const,
  reason: '30 años del tema',
  evidence: 'texto libre del cliente',
  ...(ephemerisId !== undefined && { ephemerisId }),
});

describe('E-1 y E-2 respaldadas por una efeméride registrada', () => {
  it('E-1 válida: relaja D-2, guarda la referencia y arma la evidencia desde el registro', async () => {
    const w = await nearby();
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    const result = await w.service.assign(DATE, w.candidate, { exception: e1(eph.id) });
    expect(result.data.exception).toMatchObject({ kind: 'E-1', ephemerisId: eph.id });
    expect(result.data.exception?.evidence).toContain(eph.id);
    expect(result.data.exception?.evidence).not.toContain('texto libre');
    expect(result.data.ephemerisId).toBe(eph.id);
    expect(result.evaluation?.evaluated).toEqual(
      expect.arrayContaining([expect.objectContaining({ rule: 'D-2', outcome: 'excepted' })]),
    );
    expect(await w.service.history({ date: DATE })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'assigned', ephemerisId: eph.id }),
      ]),
    );
  });

  it('E-1 o E-2 sin efeméride, inexistente, pendiente o rechazada no se aceptan', async () => {
    const w = await nearby();
    const pending = await seedEphemeris(
      w.store,
      verifiedEphemeris(2, { status: 'pending', identity: 'work|wrk_2|pending' }),
    );
    const rejected = await seedEphemeris(
      w.store,
      verifiedEphemeris(2, { status: 'rejected', statusBasis: 'mati', identity: 'work|wrk_2|x' }),
    );
    for (const exception of [
      e1(),
      { kind: 'E-2' as const, reason: 'noticia', evidence: 'un enlace' },
      e1('eph_AAAAAAAAAAAAAAAA'),
      e1(pending.id),
      e1(rejected.id),
    ]) {
      await expect(w.service.assign(DATE, w.candidate, { exception })).rejects.toEqual(
        code('RULE_VIOLATION'),
      );
    }
    expect(await w.store.get('DAY', DATE)).toBeNull();
  });

  it('E-1 exige P1, ocurrencia exacta en la fecha y relación con la canción', async () => {
    const w = await nearby();
    const p2 = await seedEphemeris(
      w.store,
      verifiedEphemeris(2, {
        identity: 'work|wrk_2|p2',
        priorities: { '2027': { level: 'P2', basis: 'mati', rule: 'mati' } },
      }),
    );
    const otherDay = await seedEphemeris(
      w.store,
      verifiedEphemeris(2, {
        identity: 'work|wrk_2|other-day',
        day: 22,
        sources: [
          makeSource({ value: { year: 1997, month: 5, day: 22, precision: 'day' } }),
          makeSource({
            provider: 'wikidata',
            value: { year: 1997, month: 5, day: 22, precision: 'day' },
          }),
        ],
      }),
    );
    const unrelated = await seedEphemeris(
      w.store,
      verifiedEphemeris(9, { entities: { ...verifiedEphemeris(9).entities, workIds: ['wrk_9'] } }),
    );
    for (const id of [p2.id, otherDay.id, unrelated.id]) {
      await expect(w.service.assign(DATE, w.candidate, { exception: e1(id) })).rejects.toEqual(
        code('RULE_VIOLATION'),
      );
    }
  });

  it('E-2 válida con una oportunidad editorial verificada por fuente oficial', async () => {
    const w = await nearby();
    const eph = await seedEphemeris(
      w.store,
      verifiedEphemeris(2, {
        kind: 'editorial-opportunity',
        identity: 'editorial-opportunity|lanzamiento',
        recurrence: 'once',
        year: 2027,
        entities: { artistIds: ['art_x'], workIds: [], musicbrainz: [], wikidata: [] },
        sources: [
          makeSource({
            provider: 'official',
            value: { year: 2027, month: 5, day: 21, precision: 'day' },
            aspect: 'event',
          }),
        ],
        statusBasis: 'mati',
        priorities: {},
      }),
    );
    const result = await w.service.assign(DATE, w.candidate, {
      exception: { kind: 'E-2', reason: 'reedición anunciada', ephemerisId: eph.id },
    });
    expect(result.data.exception).toMatchObject({ kind: 'E-2', ephemerisId: eph.id });
  });

  it('E-2 con evidencia insuficiente en el registro se rechaza', async () => {
    const w = await nearby();
    const eph = await seedEphemeris(
      w.store,
      verifiedEphemeris(2, {
        kind: 'editorial-opportunity',
        identity: 'editorial-opportunity|rumor',
        recurrence: 'once',
        year: 2027,
        entities: { artistIds: ['art_x'], workIds: [], musicbrainz: [], wikidata: [] },
        sources: [
          makeSource({
            provider: 'press',
            publisher: 'medio.example',
            value: { year: 2027, month: 5, day: 21, precision: 'day' },
            aspect: 'event',
          }),
        ],
        priorities: {},
      }),
    );
    await expect(
      w.service.assign(DATE, w.candidate, {
        exception: { kind: 'E-2', reason: 'rumor', ephemerisId: eph.id, evidence: 'confíen' },
      }),
    ).rejects.toEqual(code('RULE_VIOLATION'));
  });

  it('E-1 y E-2 no valen en una fecha protegida por el cierre, ni con override', async () => {
    const w = await nearby();
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    // Sábado 15 de mayo después de las 20 de Buenos Aires: la semana del 17 al 23 queda protegida.
    w.clock.now = new Date('2027-05-15T23:30:00Z');
    await expect(
      w.service.assign(
        DATE,
        w.candidate,
        { exception: e1(eph.id), override: true },
        { principal: 'arn:aws:iam::1:user/mati', reason: 'efeméride' },
      ),
    ).rejects.toEqual(code('PROTECTED'));
    await expect(w.service.assign(DATE, w.candidate, { exception: e1(eph.id) })).rejects.toEqual(
      code('PROTECTED'),
    );
  });

  it('una excepción no levanta reglas duras no exceptuables', async () => {
    const w = world([work(1, { genre: 'rejected', album: null })]);
    const eph = await seedEphemeris(w.store, verifiedEphemeris(1));
    const { data } = await w.service.propose({
      workId: 'wrk_1',
      notes: { es: 'n'.repeat(60), en: 'n'.repeat(60) },
    });
    await expect(w.service.approve(data.id)).rejects.toBeInstanceOf(EditorialError);
    await expect(w.service.assign(DATE, data.id, { exception: e1(eph.id) })).rejects.toBeInstanceOf(
      EditorialError,
    );
    expect(await w.store.get('DAY', DATE)).toBeNull();
  });

  it('E-3 no lleva efeméride', async () => {
    const w = await nearby();
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    await expect(
      w.service.assign(DATE, w.candidate, {
        exception: { kind: 'E-3', reason: 'decisión', ephemerisId: eph.id },
      }),
    ).rejects.toEqual(code('INVALID'));
  });

  it('si la efeméride cambia entre la lectura y la escritura, se reevalúa con lo nuevo', async () => {
    const w = await nearby();
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    const store = w.store as EditorialStore;
    const transact = store.transact.bind(store);
    let raced = false;
    store.transact = async (writes) => {
      if (!raced && writes.some((x) => x.type === 'put' && x.item.pk === 'DAY')) {
        raced = true;
        await seedEphemeris(w.store, {
          ...eph,
          status: 'pending',
          reviewReasons: ['contradicted'],
        });
      }
      return transact(writes);
    };
    await expect(w.service.assign(DATE, w.candidate, { exception: e1(eph.id) })).rejects.toEqual(
      code('RULE_VIOLATION'),
    );
    expect(raced).toBe(true);
    expect((await w.store.get('DAY', DATE))?.data).toBeUndefined();
  });

  it('vincular una efeméride usada sin excepción exige que esté verificada y ocurra ese día', async () => {
    const w = world([work(2)]);
    const id = await w.approved(2);
    const pending = await seedEphemeris(
      w.store,
      verifiedEphemeris(2, { status: 'pending', identity: 'work|wrk_2|p' }),
    );
    await expect(w.service.assign(DATE, id, { ephemerisId: pending.id })).rejects.toEqual(
      code('RULE_VIOLATION'),
    );
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    const result = await w.service.assign(DATE, id, { ephemerisId: eph.id });
    expect(result.data.ephemerisId).toBe(eph.id);
    expect(result.data.exception).toBeUndefined();
  });
});

describe('volver a guardar la misma entrada con una E-1 guardada', () => {
  it('se contrasta con el registro: si ya no la respalda, se rechaza sin tocar la fecha', async () => {
    const w = await nearby();
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    await w.service.assign(DATE, w.candidate, { exception: e1(eph.id) });
    // Mientras la efeméride vale, guardar de nuevo conserva la excepción.
    const again = await w.service.assign(DATE, w.candidate, { accept: [] });
    expect(again.data.exception).toMatchObject({ kind: 'E-1', ephemerisId: eph.id });

    await seedEphemeris(w.store, { ...eph, status: 'rejected', statusBasis: 'mati' });
    const before = (await w.store.get('DAY', DATE))?.version;
    const error = await w.service.assign(DATE, w.candidate, { accept: [] }).catch((e) => e);
    expect(error).toEqual(code('RULE_VIOLATION'));
    expect((error as Error).message).toContain(eph.id);
    expect((await w.store.get('DAY', DATE))?.version).toBe(before);
  });

  it('la revalidación del tick no cambia: conserva la excepción guardada y la canción (D3-6)', async () => {
    const w = await nearby();
    const eph = await seedEphemeris(w.store, verifiedEphemeris(2));
    const entryId = w.candidate;
    await w.service.assign(DATE, entryId, { exception: e1(eph.id) });
    await seedEphemeris(w.store, { ...eph, status: 'rejected', statusBasis: 'mati' });
    const outcome = await w.service.revalidate({ actor: 'system' });
    expect(outcome.publication).toEqual(
      expect.arrayContaining([expect.objectContaining({ date: DATE, published: true })]),
    );
    expect((await w.store.get('DAY', DATE))?.data).toMatchObject({
      entryId,
      exception: { kind: 'E-1', ephemerisId: eph.id },
    });
  });
});

import { describe, expect, it } from 'vitest';
import { createCatalogService } from '../../src/catalog/service.ts';
import { EditorialError } from '../../src/editorial/service.ts';
import {
  EPHEMERIS_ID_PARTITION,
  EPHEMERIS_PARTITION,
  identityOf,
  ephemerisId,
} from '../../src/ephemeris/model.ts';
import { createEphemerisRepository } from '../../src/ephemeris/repository.ts';
import {
  createEphemerisService,
  type Observation,
  type ManualEphemeris,
} from '../../src/ephemeris/service.ts';
import { work, world } from '../support/editorial.ts';
import { makeSource } from '../support/ephemeris.ts';

const DAY = { year: 1997, month: 5, day: 21, precision: 'day' as const };
const MATI = { reason: 'revisión de Mati', principal: 'arn:aws:sts::1:mati' };

function setup() {
  const w = world([work(1), work(2)]);
  let sequence = 0;
  const clock = { now: new Date('2026-12-13T12:00:00.000Z') };
  const service = createEphemerisService({
    store: w.store,
    catalog: w.catalog,
    now: () => clock.now,
    newId: () => `id${String((sequence += 1)).padStart(4, '0')}`,
  });
  const repository = createEphemerisRepository(w.store);
  return { ...w, service, repository, clock };
}

const observation = (overrides: Partial<Observation> = {}): Observation => ({
  kind: 'work-anniversary',
  subject: { workId: 'wrk_1' },
  label: 'Aniversario del lanzamiento',
  value: DAY,
  recurrence: 'annual',
  entities: { artistIds: ['art_1'], workIds: ['wrk_1'], musicbrainz: [], wikidata: [] },
  sources: [makeSource({ provider: 'musicbrainz' }), makeSource({ provider: 'wikidata' })],
  assessment: { outcome: 'agree', reasons: [] },
  ...overrides,
});

const manual = (overrides: Partial<ManualEphemeris> = {}): ManualEphemeris => ({
  kind: 'argentine-date',
  slug: 'fecha-sintetica',
  label: 'Fecha argentina sintética',
  value: { year: 1983, month: 12, day: 10, precision: 'day' },
  recurrence: 'annual',
  sources: [
    makeSource({
      provider: 'official',
      publisher: 'gob.example',
      reference: 'https://gob.example/fecha',
      value: { year: 1983, month: 12, day: 10, precision: 'day' },
      aspect: 'event',
    }),
  ],
  ...overrides,
});

const code = (expected: string) => expect.objectContaining({ code: expected }) as unknown as Error;
const partitions = async (store: { snapshot(): { pk: string }[] }) =>
  [...new Set(store.snapshot().map((i) => i.pk.replace(/#\d{4}$/, '#YEAR')))].sort();

describe('recopilación (ingest)', () => {
  it('crea una efeméride verificada cuando las fuentes coinciden, con historial', async () => {
    const { service, repository } = setup();
    const result = await service.ingest([observation()], { requestId: 'collect-1' });
    expect(result.items).toEqual([
      expect.objectContaining({ outcome: 'created', status: 'verified', lostValidity: false }),
    ]);
    const id = ephemerisId(identityOf({ kind: 'work-anniversary', workId: 'wrk_1' }));
    const stored = await repository.get(id);
    expect(stored?.ephemeris).toMatchObject({
      status: 'verified',
      statusBasis: 'automatic',
      origin: 'collector',
      revision: 1,
    });
    const history = await service.history(id);
    expect(history.map((e) => e.action)).toEqual(['ephemeris-recorded']);
    expect(history[0]).toMatchObject({ actor: 'system', ephemerisId: id });
  });

  it('repetir la recopilación no duplica ni escribe si nada cambió', async () => {
    const { service, store } = setup();
    await service.ingest([observation()], { requestId: 'collect-1' });
    const before = store.snapshot();
    const again = await service.ingest([observation()], { requestId: 'collect-2' });
    expect(again.items[0]?.outcome).toBe('unchanged');
    expect(store.snapshot()).toEqual(before);
  });

  it('dos recopilaciones simultáneas dejan un solo registro', async () => {
    const { service, store } = setup();
    await Promise.all([
      service.ingest([observation()], { requestId: 'collect-a' }),
      service.ingest([observation()], { requestId: 'collect-b' }),
    ]);
    expect((await store.list(EPHEMERIS_PARTITION)).length).toBe(1);
    expect((await store.list(EPHEMERIS_ID_PARTITION)).length).toBe(1);
  });

  it('solo toca particiones de efemérides, historial e idempotencia', async () => {
    const { service, store } = setup();
    await service.ingest([observation()], { requestId: 'collect-1' });
    expect(await partitions(store)).toEqual(['EPH', 'EPHID', 'EVENT#YEAR', 'REQ']);
  });

  it('un fallo parcial no invalida lo verificado; una contradicción sí', async () => {
    const { service } = setup();
    await service.ingest([observation()], { requestId: 'c1' });
    const partial = await service.ingest(
      [
        observation({
          sources: [makeSource({ provider: 'musicbrainz' })],
          assessment: { outcome: 'insufficient', reasons: ['provider-unavailable'] },
        }),
      ],
      { requestId: 'c2' },
    );
    expect(partial.items[0]).toMatchObject({ status: 'verified', lostValidity: false });
    const contradicted = await service.ingest(
      [observation({ assessment: { outcome: 'disagree', reasons: ['sources-disagree'] } })],
      { requestId: 'c3' },
    );
    expect(contradicted.items[0]).toMatchObject({ status: 'pending', lostValidity: true });
  });

  it('nunca pisa una decisión de Mati ni su prioridad', async () => {
    const { service } = setup();
    const created = await service.ingest(
      [observation({ assessment: { outcome: 'insufficient', reasons: [] } })],
      { requestId: 'c1' },
    );
    const id = created.items[0]?.id as string;
    await service.reject(id, { ...MATI, expectedVersion: 1 });
    await service.setPriority(id, 2027, 'P1', MATI);
    const later = await service.ingest([observation()], { requestId: 'c2' });
    expect(later.items[0]).toMatchObject({ status: 'rejected' });
    const { data } = await service.get(id);
    expect(data.priorities['2027']).toMatchObject({ level: 'P1', basis: 'mati' });
  });

  it('clasifica por regla las ocurrencias del horizonte y deja la duda de núcleo', async () => {
    const { service } = setup();
    const result = await service.ingest([observation()], {
      requestId: 'c1',
      horizon: { from: '2027-01-01', to: '2027-12-31' },
    });
    const { data } = await service.get(result.items[0]?.id as string);
    expect(data.priorities).toEqual({
      '2027': {
        level: 'P2',
        basis: 'rule',
        rule: 'round-anniversary',
        question: 'core-membership',
      },
    });
  });

  it('una corrección de fecha conserva la identidad y mueve la clave', async () => {
    const { service, repository } = setup();
    const first = await service.ingest([observation()], { requestId: 'c1' });
    const id = first.items[0]?.id as string;
    await service.ingest([observation({ value: { ...DAY, day: 22 } })], { requestId: 'c2' });
    expect((await repository.listDay('05-21')).length).toBe(0);
    expect((await repository.listDay('05-22')).map((e) => e.id)).toEqual([id]);
    expect((await repository.get(id))?.ephemeris.day).toBe(22);
  });

  it('identidades ambiguas o nombres en lugar de ids se rechazan sin escribir', async () => {
    const { service, store } = setup();
    const result = await service.ingest([observation({ subject: { workId: 'Everlong' } })], {
      requestId: 'c1',
    });
    expect(result.items[0]).toMatchObject({ outcome: 'invalid' });
    expect(await store.list(EPHEMERIS_PARTITION)).toEqual([]);
  });

  it('una obra fusionada conserva su efeméride sin duplicarla', async () => {
    const { service, store, catalog } = setup();
    const first = await service.ingest([observation()], { requestId: 'c1' });
    await createCatalogService(catalog).merge('wrk_1', 'wrk_2', 'misma obra');
    const again = await service.ingest(
      [
        observation({
          subject: { workId: 'wrk_2' },
          entities: { artistIds: ['art_2'], workIds: ['wrk_2'], musicbrainz: [], wikidata: [] },
        }),
      ],
      { requestId: 'c2' },
    );
    expect(again.items[0]?.id).toBe(first.items[0]?.id);
    expect((await store.list(EPHEMERIS_PARTITION)).length).toBe(1);
    const { data } = await service.get(first.items[0]?.id as string);
    expect(data.entities.workIds).toEqual(['wrk_1', 'wrk_2']);
  });

  it('rechaza referencias de Spotify en las fuentes', async () => {
    const { service } = setup();
    const result = await service.ingest(
      [observation({ sources: [makeSource({ reference: 'https://open.spotify.com/track/x' })] })],
      { requestId: 'c1' },
    );
    expect(result.items[0]).toMatchObject({ outcome: 'invalid' });
  });
});

describe('registro manual y decisiones de Mati', () => {
  it('registra pendiente con auditoría e idempotencia', async () => {
    const { service } = setup();
    const first = await service.register(manual(), { ...MATI, requestId: 'reg-1' });
    expect(first.data).toMatchObject({ status: 'pending', origin: 'manual', revision: 1 });
    expect(first.eventId).toMatch(/^evt_/);
    const replay = await service.register(manual(), { ...MATI, requestId: 'reg-1' });
    expect(replay).toMatchObject({ replayed: true, eventId: first.eventId });
    await expect(
      service.register(manual({ label: 'otra' }), { ...MATI, requestId: 'reg-1' }),
    ).rejects.toThrow(code('REQUEST_REUSED'));
    await expect(service.register(manual(), { ...MATI, requestId: 'reg-2' })).rejects.toThrow(
      code('ALREADY_EXISTS'),
    );
  });

  it('exige motivo, entidades del catálogo y deja fuera dryRun', async () => {
    const { service, store } = setup();
    await expect(service.register(manual(), { principal: 'p' })).rejects.toThrow(code('INVALID'));
    await expect(
      service.register(
        manual({
          entities: { artistIds: ['art_999'], workIds: [], musicbrainz: [], wikidata: [] },
        }),
        MATI,
      ),
    ).rejects.toThrow(code('NOT_FOUND'));
    const dry = await service.register(manual(), { ...MATI, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(store.snapshot()).toEqual([]);
  });

  it('verificar exige evidencia suficiente y la versión esperada', async () => {
    const { service } = setup();
    const weak = manual({
      slug: 'noticia-debil',
      kind: 'music-event',
      recurrence: 'once',
      value: { year: 2027, month: 2, day: 1, precision: 'day' },
      sources: [
        makeSource({
          provider: 'press',
          publisher: 'diario.example',
          value: { year: 2027, month: 2, day: 1, precision: 'day' },
          aspect: 'event',
        }),
      ],
    });
    const { data } = await service.register(weak, MATI);
    await expect(service.verify(data.id, { ...MATI, expectedVersion: 1 })).rejects.toThrow(
      code('RULE_VIOLATION'),
    );
    const ok = await service.register(manual(), MATI);
    await expect(service.verify(ok.data.id, { ...MATI, expectedVersion: 7 })).rejects.toThrow(
      code('VERSION_CONFLICT'),
    );
    const verified = await service.verify(ok.data.id, { ...MATI, expectedVersion: 1 });
    expect(verified.data).toMatchObject({ status: 'verified', statusBasis: 'mati', revision: 2 });
  });

  it('una corrección de fecha de lo verificado vuelve a pendiente y avisa', async () => {
    const { service } = setup();
    const { data } = await service.register(manual(), MATI);
    await service.verify(data.id, { ...MATI, expectedVersion: 1 });
    const changed = await service.update(
      data.id,
      { value: { year: 1983, month: 12, day: 11, precision: 'day' } },
      { ...MATI, expectedVersion: 2 },
    );
    expect(changed.data).toMatchObject({ status: 'pending', reviewReasons: ['date-corrected'] });
    expect(changed.lostValidity).toBe(true);
  });

  it('las de duelo o memoria solo las verifica Mati', async () => {
    const { service } = setup();
    const result = await service.ingest(
      [observation({ kind: 'death', subject: { artistId: 'art_1' } })],
      { requestId: 'c1' },
    );
    expect(result.items[0]).toMatchObject({ status: 'pending' });
    const { data } = await service.get(result.items[0]?.id as string);
    expect(data).toMatchObject({ mourning: true, reviewReasons: ['mourning'] });
    const verified = await service.verify(data.id, { ...MATI, expectedVersion: 1 });
    expect(verified.data.status).toBe('verified');
  });

  it('un rechazo manual concurrente con una recopilación tardía se conserva', async () => {
    const { service, store } = setup();
    const created = await service.ingest([observation()], { requestId: 'c1' });
    const id = created.items[0]?.id as string;
    // La recopilación lee antes del rechazo y escribe después: su transacción choca y reintenta.
    const transact = store.transact.bind(store);
    let rejected = false;
    store.transact = async (writes) => {
      if (!rejected) {
        rejected = true;
        await service.reject(id, { ...MATI, expectedVersion: 1 });
      }
      return transact(writes);
    };
    await service.ingest([observation({ assessment: { outcome: 'disagree', reasons: [] } })], {
      requestId: 'c2',
    });
    const { data } = await service.get(id);
    expect(data).toMatchObject({ status: 'rejected', statusBasis: 'mati' });
    expect(data.reviewReasons).toContain('sources-disagree');
  });
});

describe('reverificación (recordCheck)', () => {
  it('guarda las fuentes consultadas como procedencia sin cambiar la fecha', async () => {
    const { service } = setup();
    const created = await service.ingest([observation()], { requestId: 'c1' });
    const id = created.items[0]?.id as string;
    const checked = await service.recordCheck(
      id,
      {
        outcome: 'confirmed',
        sources: [
          makeSource({ provider: 'wikidata', reference: 'https://wikidata.example/nueva' }),
        ],
      },
      { requestId: 'r1' },
    );
    expect(checked.data.sources.map((s) => s.reference)).toContain(
      'https://wikidata.example/nueva',
    );
    expect(checked.data).toMatchObject({ status: 'verified', month: 5, day: 21 });
    await expect(
      service.recordCheck(
        id,
        {
          outcome: 'confirmed',
          sources: [makeSource({ reference: 'https://open.spotify.com/x' })],
        },
        { requestId: 'r2' },
      ),
    ).rejects.toThrow(code('INVALID'));
  });

  it('contradicción confirmada invalida; indisponibilidad no; repetir no duplica', async () => {
    const { service } = setup();
    const created = await service.ingest([observation()], { requestId: 'c1' });
    const id = created.items[0]?.id as string;
    const unavailable = await service.recordCheck(
      id,
      { outcome: 'unavailable' },
      { requestId: 'r1' },
    );
    expect(unavailable.data).toMatchObject({ status: 'verified' });
    expect(unavailable.lostValidity).toBe(false);
    const lost = await service.recordCheck(id, { outcome: 'contradicted' }, { requestId: 'r2' });
    expect(lost.data.status).toBe('pending');
    expect(lost.lostValidity).toBe(true);
    const replay = await service.recordCheck(id, { outcome: 'contradicted' }, { requestId: 'r2' });
    expect(replay.replayed).toBe(true);
    const actions = (await service.history(id)).map((e) => e.action);
    expect(actions.filter((a) => a === 'ephemeris-checked')).toHaveLength(2);
  });

  it('no existe: NOT_FOUND', async () => {
    const { service } = setup();
    await expect(
      service.recordCheck('eph_AAAAAAAAAAAAAAAA', { outcome: 'confirmed' }, { requestId: 'r' }),
    ).rejects.toThrow(EditorialError);
  });
});

describe('consultas', () => {
  it('ocurrencias de un tramo que cruza el año, con prioridad y estado', async () => {
    const { service, repository } = setup();
    await service.ingest(
      [
        observation({
          value: { year: 1996, month: 12, day: 30, precision: 'day' },
          sources: (['musicbrainz', 'wikidata'] as const).map((provider) =>
            makeSource({ provider, value: { year: 1996, month: 12, day: 30, precision: 'day' } }),
          ),
        }),
        observation({
          kind: 'birth',
          subject: { artistId: 'art_2' },
          value: { year: 1969, month: 1, day: 2, precision: 'day' },
          sources: [
            makeSource({
              provider: 'musicbrainz',
              value: { year: 1969, month: 1, day: 2, precision: 'day' },
              aspect: 'event',
            }),
            makeSource({
              provider: 'wikidata',
              value: { year: 1969, month: 1, day: 2, precision: 'day' },
              aspect: 'event',
            }),
          ],
        }),
      ],
      { requestId: 'c1' },
    );
    const found = await repository.occurrences('2026-12-20', '2027-01-10');
    expect(
      found.map((o) => [o.date, o.anniversary, o.priority?.level, o.ephemeris.status]),
    ).toEqual([
      ['2026-12-30', 30, 'P2', 'verified'],
      ['2027-01-02', 58, 'P3', 'verified'],
    ]);
    const filtered = await service.list({ from: '2026-12-20', to: '2027-01-10', kind: 'birth' });
    expect(filtered.map((o) => o.date)).toEqual(['2027-01-02']);
  });
});

describe('correcciones de la revisión', () => {
  const at = (value: { year: number; month: number; day: number }) => ({
    ...value,
    precision: 'day' as const,
  });
  const LATER = at({ year: 1998, month: 3, day: 2 });

  it('una obra con varias fechas en Wikidata se verifica por la publicación original', async () => {
    const { service } = setup();
    const statement = 'https://www.wikidata.org/wiki/Q100#P577';
    const result = await service.ingest(
      [
        observation({
          sources: [
            makeSource({ provider: 'musicbrainz' }),
            makeSource({ provider: 'wikidata', reference: statement }),
            makeSource({
              provider: 'wikidata',
              reference: statement,
              value: LATER,
              aspect: undefined,
            }),
          ],
        }),
      ],
      { requestId: 'c1' },
    );
    expect(result.items[0]).toMatchObject({ status: 'verified' });
    const { data } = await service.get(result.items[0]?.id as string);
    expect(data.sources).toHaveLength(3);
  });

  it('la recopilación no pisa lo que Mati corrigió en un registro pendiente', async () => {
    const { service } = setup();
    const insufficient = { outcome: 'insufficient' as const, reasons: ['incomplete-date'] };
    const created = await service.ingest([observation({ assessment: insufficient })], {
      requestId: 'c1',
    });
    const id = created.items[0]?.id as string;
    const mb = makeSource({ provider: 'musicbrainz' });
    await service.update(
      id,
      {
        label: 'Etiqueta de Mati',
        value: { ...DAY, day: 22 },
        recurrence: 'once',
        entities: { artistIds: [], workIds: ['wrk_1'], musicbrainz: [], wikidata: [] },
        sources: [mb],
      },
      { ...MATI, expectedVersion: 1 },
    );
    await service.ingest([observation()], { requestId: 'c2' });
    const { data } = await service.get(id);
    expect(data).toMatchObject({
      label: 'Etiqueta de Mati',
      day: 22,
      recurrence: 'once',
      entities: { artistIds: [], workIds: ['wrk_1'] },
    });
    expect(data.sources.map((s) => s.provider)).toEqual(['musicbrainz']);
    expect(data.status).toBe('pending');
  });

  it('la recopilación no vuelve a marcar duelo si Mati lo quitó', async () => {
    const { service } = setup();
    const death = observation({ kind: 'death', subject: { artistId: 'art_1' }, mourning: true });
    const created = await service.ingest([death], { requestId: 'c1' });
    const id = created.items[0]?.id as string;
    await service.update(id, { mourning: false }, { ...MATI, expectedVersion: 1 });
    await service.ingest([death], { requestId: 'c2' });
    expect((await service.get(id)).data.mourning).toBe(false);
  });

  it('dos registros de obras fusionadas se pliegan en uno sin perder el id viejo', async () => {
    const { service, store, catalog } = setup();
    const one = await service.ingest([observation()], { requestId: 'c1' });
    const twoObs = observation({
      subject: { workId: 'wrk_2' },
      entities: { artistIds: ['art_2'], workIds: ['wrk_2'], musicbrainz: [], wikidata: [] },
    });
    const two = await service.ingest([twoObs], { requestId: 'c2' });
    await createCatalogService(catalog).merge('wrk_1', 'wrk_2', 'misma obra');
    await service.ingest([twoObs], { requestId: 'c3' });
    expect((await store.list(EPHEMERIS_PARTITION)).length).toBe(1);
    const old = await service.get(one.items[0]?.id as string);
    expect(old.data.id).toBe(two.items[0]?.id);
    expect(old.data.entities.workIds).toEqual(['wrk_2', 'wrk_1']);
  });

  it('un registro sin decisiones se pliega en el que tiene una decisión de Mati', async () => {
    const { service, store, catalog } = setup();
    const one = await service.ingest([observation()], { requestId: 'c1' });
    await service.reject(one.items[0]?.id as string, { ...MATI, expectedVersion: 1 });
    const twoObs = observation({
      subject: { workId: 'wrk_2' },
      entities: { artistIds: ['art_2'], workIds: ['wrk_2'], musicbrainz: [], wikidata: [] },
    });
    const two = await service.ingest([twoObs], { requestId: 'c2' });
    await createCatalogService(catalog).merge('wrk_1', 'wrk_2', 'misma obra');
    await service.ingest([twoObs], { requestId: 'c3' });
    expect((await store.list(EPHEMERIS_PARTITION)).length).toBe(1);
    const survivor = await service.get(two.items[0]?.id as string);
    expect(survivor.data).toMatchObject({
      id: one.items[0]?.id,
      status: 'rejected',
      statusBasis: 'mati',
    });
  });

  it('si plegar perdería una decisión de Mati, conserva ambos y avisa', async () => {
    const { service, store, catalog } = setup();
    const one = await service.ingest([observation()], { requestId: 'c1' });
    await service.reject(one.items[0]?.id as string, { ...MATI, expectedVersion: 1 });
    const twoObs = observation({
      subject: { workId: 'wrk_2' },
      entities: { artistIds: ['art_2'], workIds: ['wrk_2'], musicbrainz: [], wikidata: [] },
    });
    const two = await service.ingest([twoObs], { requestId: 'c2' });
    await service.setPriority(two.items[0]?.id as string, 2027, 'P1', MATI);
    await createCatalogService(catalog).merge('wrk_1', 'wrk_2', 'misma obra');
    await service.ingest([twoObs], { requestId: 'c3' });
    expect((await store.list(EPHEMERIS_PARTITION)).length).toBe(2);
    const kept = await service.get(one.items[0]?.id as string);
    const other = await service.get(two.items[0]?.id as string);
    expect(kept.data).toMatchObject({ status: 'rejected', statusBasis: 'mati' });
    expect(kept.data.reviewReasons).toContain('possible-duplicate');
    expect(other.data.reviewReasons).toContain('possible-duplicate');
    expect(other.data.priorities['2027']).toMatchObject({ level: 'P1', basis: 'mati' });
  });

  it('una fuente vieja del recopilador se reemplaza y deja volver a verificar', async () => {
    const { service } = setup();
    const created = await service.ingest(
      [
        observation({
          sources: [
            makeSource({
              provider: 'musicbrainz',
              reference: 'https://musicbrainz.org/a',
              value: LATER,
            }),
            makeSource({ provider: 'wikidata' }),
          ],
          assessment: { outcome: 'disagree', reasons: ['sources-disagree'] },
        }),
      ],
      { requestId: 'c1' },
    );
    expect(created.items[0]).toMatchObject({ status: 'pending' });
    const fixed = await service.ingest(
      [
        observation({
          sources: [
            makeSource({ provider: 'musicbrainz', reference: 'https://musicbrainz.org/b' }),
            makeSource({ provider: 'wikidata' }),
          ],
        }),
      ],
      { requestId: 'c2' },
    );
    expect(fixed.items[0]).toMatchObject({ status: 'verified' });
    const { data } = await service.get(created.items[0]?.id as string);
    expect(data.sources.map((s) => s.reference)).not.toContain('https://musicbrainz.org/a');
  });

  it('una fuente manual no la reemplaza el recopilador', async () => {
    const { service } = setup();
    const created = await service.ingest(
      [observation({ assessment: { outcome: 'insufficient', reasons: [] } })],
      { requestId: 'c1' },
    );
    const id = created.items[0]?.id as string;
    const cited = makeSource({
      provider: 'musicbrainz',
      reference: 'https://musicbrainz.org/mati',
    });
    await service.addSource(id, cited, { ...MATI, expectedVersion: 1 });
    await service.ingest([observation()], { requestId: 'c2' });
    const { data } = await service.get(id);
    expect(data.sources.map((s) => s.reference)).toContain('https://musicbrainz.org/mati');
  });

  it('reintentar en el mismo mes con los mismos datos se reproduce', async () => {
    const { service } = setup();
    await service.ingest([observation()], { requestId: 'month-1' });
    const again = observation({
      sources: observation().sources.map((s) => ({
        ...s,
        retrievedAt: '2026-12-02T00:00:00.000Z',
      })),
    });
    const retry = await service.ingest([again], { requestId: 'month-1' });
    expect(retry.items[0]).toMatchObject({ outcome: 'unchanged', status: 'verified' });
  });

  it('datos distintos con el mismo requestId se evalúan sin abortar el lote', async () => {
    const { service } = setup();
    await service.ingest([observation()], { requestId: 'month-1' });
    const retry = await service.ingest(
      [observation({ label: 'Otra etiqueta' }), observation({ subject: { workId: 'wrk_2' } })],
      { requestId: 'month-1' },
    );
    expect(retry.items.map((i) => i.outcome)).toEqual(['updated', 'created']);
  });

  it('dos observaciones del mismo registro en un lote no pierden el resto', async () => {
    const { service } = setup();
    const result = await service.ingest(
      [
        observation(),
        observation({ label: 'Duplicada' }),
        observation({ subject: { workId: 'wrk_2' } }),
      ],
      { requestId: 'c1' },
    );
    expect(result.items.map((i) => i.outcome)).toEqual(['created', 'updated', 'created']);
  });

  it('agregar una fuente que supera el máximo se rechaza', async () => {
    const { service } = setup();
    const sources = Array.from({ length: 20 }, (_, i) =>
      makeSource({
        provider: 'official',
        publisher: 'gob.example',
        reference: `https://gob.example/fecha/${i}`,
        value: { year: 1983, month: 12, day: 10, precision: 'day' },
        aspect: 'event',
      }),
    );
    const { data } = await service.register(manual({ sources }), MATI);
    await expect(
      service.addSource(
        data.id,
        { ...sources[0]!, reference: 'https://gob.example/fecha/extra' },
        { ...MATI, expectedVersion: 1 },
      ),
    ).rejects.toThrow(code('INVALID'));
  });

  it('la recopilación no acumula más fuentes que el máximo', async () => {
    const { service } = setup();
    const many = (aspect: 'recording' | 'reissue', n: number, retrievedAt: string) =>
      Array.from({ length: n }, (_, i) =>
        makeSource({
          provider: 'wikidata',
          reference: `https://www.wikidata.org/wiki/Q${aspect.length}${i}#P577`,
          value: LATER,
          aspect,
          retrievedAt,
        }),
      );
    const base = [makeSource({ provider: 'musicbrainz' }), makeSource({ provider: 'wikidata' })];
    const created = await service.ingest(
      [observation({ sources: [...base, ...many('recording', 18, '2026-11-01T00:00:00.000Z')] })],
      { requestId: 'c1' },
    );
    await service.ingest(
      [observation({ sources: [...base, ...many('reissue', 5, '2026-12-01T00:00:00.000Z')] })],
      { requestId: 'c2' },
    );
    const { data } = await service.get(created.items[0]?.id as string);
    expect(data.sources).toHaveLength(20);
    expect(data.sources.filter((s) => s.aspect === 'reissue')).toHaveLength(5);
    expect(data.status).toBe('verified');
  });

  it('registrar con una obra fusionada no duplica', async () => {
    const { service, catalog } = setup();
    await service.ingest(
      [
        observation({
          subject: { workId: 'wrk_2' },
          entities: { artistIds: [], workIds: ['wrk_2'], musicbrainz: [], wikidata: [] },
        }),
      ],
      { requestId: 'c1' },
    );
    await createCatalogService(catalog).merge('wrk_1', 'wrk_2', 'misma obra');
    await expect(
      service.register(
        manual({ kind: 'work-anniversary', slug: undefined, workId: 'wrk_1' }),
        MATI,
      ),
    ).rejects.toThrow(code('ALREADY_EXISTS'));
  });

  it('un alta manual con una obra fusionada conserva ambas obras', async () => {
    const { service, catalog } = setup();
    await createCatalogService(catalog).merge('wrk_1', 'wrk_2', 'misma obra');
    const created = await service.register(
      manual({ kind: 'work-anniversary', slug: undefined, workId: 'wrk_1' }),
      MATI,
    );
    expect([...created.data.entities.workIds].sort()).toEqual(['wrk_1', 'wrk_2']);
  });

  it('solo Mati verifica, rechaza o corrige', async () => {
    const { service } = setup();
    const result = await service.ingest(
      [observation({ kind: 'death', subject: { artistId: 'art_1' } })],
      { requestId: 'c1' },
    );
    const id = result.items[0]?.id as string;
    await expect(service.verify(id, { actor: 'system', expectedVersion: 1 })).rejects.toThrow(
      code('INVALID'),
    );
    await expect(service.reject(id, { actor: 'system' })).rejects.toThrow(code('INVALID'));
    expect((await service.get(id)).data.status).toBe('pending');
  });

  it('una reverificación confirmada con fuentes que contradicen no renueva', async () => {
    const { service } = setup();
    const created = await service.ingest([observation()], { requestId: 'c1' });
    const id = created.items[0]?.id as string;
    const checked = await service.recordCheck(
      id,
      { outcome: 'confirmed', sources: [makeSource({ provider: 'wikidata', value: LATER })] },
      { requestId: 'r1' },
    );
    expect(checked.data.status).toBe('pending');
    expect(checked.lostValidity).toBe(true);
  });
});

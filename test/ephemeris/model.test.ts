import { describe, expect, it } from 'vitest';
import {
  applyCheck,
  classify,
  ephemerisId,
  evidenceProblems,
  exceptionSupport,
  identityOf,
  isRoundAnniversary,
  occurrencesBetween,
  sortKeyOf,
  transition,
  EphemerisDomainError,
} from '../../src/ephemeris/model.ts';
import { makeEphemeris, makeSource } from '../support/ephemeris.ts';

const RG = '3d6c8b7a-1f2e-4a5b-9c8d-0e1f2a3b4c5d';
const NOW = new Date('2026-12-13T12:00:00.000Z');

describe('identidad', () => {
  it('es estable y no depende de la fecha ni del orden de ejecución', () => {
    const a = identityOf({ kind: 'birth', artistId: 'art_grohl' });
    expect(a).toBe('birth|art_grohl');
    expect(ephemerisId(a)).toBe(ephemerisId('birth|art_grohl'));
    expect(ephemerisId(a)).toMatch(/^eph_[A-Za-z0-9_-]{16}$/);
    expect(ephemerisId(a)).not.toBe(ephemerisId('death|art_grohl'));
  });

  it('usa identidades canónicas del catálogo y nunca nombres', () => {
    expect(identityOf({ kind: 'work-anniversary', workId: 'wrk_abc' })).toBe(
      'work|wrk_abc|release',
    );
    expect(identityOf({ kind: 'album-anniversary', releaseGroupMbid: RG })).toBe(
      `album|mbrg:${RG}`,
    );
    expect(identityOf({ kind: 'album-anniversary', wikidata: 'Q123' })).toBe('album|wd:Q123');
    expect(() => identityOf({ kind: 'birth', artistId: 'Dave Grohl' })).toThrow(
      EphemerisDomainError,
    );
    expect(() => identityOf({ kind: 'work-anniversary', workId: 'Everlong' })).toThrow(
      EphemerisDomainError,
    );
  });

  it('las manuales sin entidad necesitan un slug estable', () => {
    expect(identityOf({ kind: 'argentine-date', slug: 'dia-de-la-memoria' })).toBe(
      'argentine-date|dia-de-la-memoria',
    );
    expect(() => identityOf({ kind: 'music-event' })).toThrow(EphemerisDomainError);
    expect(() => identityOf({ kind: 'music-event', slug: 'Con Espacios' })).toThrow(
      EphemerisDomainError,
    );
  });

  it('la clave de orden sigue la precisión sin inventar el día', () => {
    expect(sortKeyOf(makeEphemeris({ month: 3, day: 7, precision: 'day' }))).toMatch(/^03-07#eph_/);
    expect(sortKeyOf(makeEphemeris({ month: 3, day: undefined, precision: 'month' }))).toMatch(
      /^03-00#eph_/,
    );
    expect(
      sortKeyOf(makeEphemeris({ month: undefined, day: undefined, precision: 'year' })),
    ).toMatch(/^00-00#eph_/);
  });
});

describe('ocurrencias', () => {
  it('una anual ocurre cada año del tramo, con su número de aniversario', () => {
    const eph = makeEphemeris({ month: 1, day: 14, year: 1969 });
    expect(occurrencesBetween(eph, '2026-12-01', '2028-01-31')).toEqual([
      { ephemerisId: eph.id, date: '2027-01-14', editorialYear: 2027, anniversary: 58 },
      { ephemerisId: eph.id, date: '2028-01-14', editorialYear: 2028, anniversary: 59 },
    ]);
  });

  it('cruza el fin de año sin perder fechas', () => {
    const dec = makeEphemeris({ month: 12, day: 30, year: 1990 });
    const jan = makeEphemeris({ month: 1, day: 2, year: 1990 });
    expect(occurrencesBetween(dec, '2026-12-20', '2027-01-10').map((o) => o.date)).toEqual([
      '2026-12-30',
    ]);
    expect(occurrencesBetween(jan, '2026-12-20', '2027-01-10').map((o) => o.date)).toEqual([
      '2027-01-02',
    ]);
  });

  it('una única solo ocurre en su año', () => {
    const eph = makeEphemeris({ recurrence: 'once', month: 2, day: 3, year: 2027 });
    expect(occurrencesBetween(eph, '2027-01-01', '2028-12-31')).toEqual([
      { ephemerisId: eph.id, date: '2027-02-03', editorialYear: 2027 },
    ]);
  });

  it('sin día conocido no hay ocurrencia concreta', () => {
    const month = makeEphemeris({ precision: 'month', day: undefined });
    const year = makeEphemeris({ precision: 'year', month: undefined, day: undefined });
    expect(occurrencesBetween(month, '2027-01-01', '2027-12-31')).toEqual([]);
    expect(occurrencesBetween(year, '2027-01-01', '2027-12-31')).toEqual([]);
  });

  it('el 29 de febrero solo ocurre en años bisiestos', () => {
    const eph = makeEphemeris({ month: 2, day: 29, year: 1980 });
    expect(occurrencesBetween(eph, '2027-01-01', '2028-12-31').map((o) => o.date)).toEqual([
      '2028-02-29',
    ]);
  });

  it('no ocurre antes del acontecimiento original', () => {
    const eph = makeEphemeris({ month: 5, day: 1, year: 2027 });
    expect(occurrencesBetween(eph, '2027-01-01', '2027-12-31')).toEqual([]);
  });
});

describe('prioridad', () => {
  it('redondo: 10, 20, 25, 30, 40, 50 y múltiplos', () => {
    expect([10, 20, 25, 30, 40, 50, 60, 75, 100].every(isRoundAnniversary)).toBe(true);
    expect([0, 1, 5, 15, 33, 58].some(isRoundAnniversary)).toBe(false);
  });

  it('un redondo del núcleo es P1; si no se sabe, queda P2 con la pregunta para Mati', () => {
    const eph = makeEphemeris({ kind: 'work-anniversary', month: 5, day: 21, year: 1997 });
    expect(classify(eph, 2027, { core: true })).toEqual({
      level: 'P1',
      basis: 'rule',
      rule: 'round-anniversary-core',
    });
    expect(classify(eph, 2027, {})).toEqual({
      level: 'P2',
      basis: 'rule',
      rule: 'round-anniversary',
      question: 'core-membership',
    });
    expect(classify(eph, 2027, { core: false })).toEqual({
      level: 'P2',
      basis: 'rule',
      rule: 'round-anniversary',
    });
  });

  it('un aniversario no redondo es P3 y nunca se clasifica P0 solo', () => {
    const eph = makeEphemeris({ kind: 'birth', year: 1969 });
    expect(classify(eph, 2027, { core: true })).toEqual({
      level: 'P3',
      basis: 'rule',
      rule: 'non-round-anniversary',
    });
  });

  it('la decisión de Mati para ese año no la pisa la regla', () => {
    const eph = makeEphemeris({
      year: 1997,
      priorities: { '2027': { level: 'P1', basis: 'mati', rule: 'mati' } },
    });
    expect(classify(eph, 2027, { core: false })).toEqual({
      level: 'P1',
      basis: 'mati',
      rule: 'mati',
    });
  });

  it('sin año original o en manuales sin prioridad de Mati no hay clasificación automática', () => {
    expect(classify(makeEphemeris({ year: undefined }), 2027, {})).toBeUndefined();
    expect(
      classify(makeEphemeris({ kind: 'argentine-date', origin: 'manual' }), 2027, {}),
    ).toBeUndefined();
  });
});

describe('evidencia', () => {
  const mb = makeSource({ provider: 'musicbrainz' });
  const wd = makeSource({ provider: 'wikidata', referenced: true });

  it('con entidad: MusicBrainz y Wikidata coinciden', () => {
    expect(evidenceProblems(makeEphemeris({ sources: [mb, wd] }), 'system')).toEqual([]);
    expect(evidenceProblems(makeEphemeris({ sources: [mb] }), 'system')).toEqual([
      'missing-source',
    ]);
  });

  it('una discrepancia o una fecha que no es la original no alcanzan', () => {
    const other = makeSource({
      provider: 'wikidata',
      value: { year: 1997, month: 5, day: 22, precision: 'day' },
    });
    expect(evidenceProblems(makeEphemeris({ sources: [mb, wd, other] }), 'system')).toContain(
      'sources-disagree',
    );
    const reissue = makeSource({ provider: 'wikidata', aspect: 'reissue' });
    expect(evidenceProblems(makeEphemeris({ sources: [mb, reissue] }), 'system')).toContain(
      'missing-source',
    );
  });

  it('una fuente con menos precisión compatible no contradice', () => {
    const yearOnly = makeSource({ provider: 'wikidata', value: { year: 1997, precision: 'year' } });
    expect(evidenceProblems(makeEphemeris({ sources: [mb, wd, yearOnly] }), 'system')).toEqual([]);
  });

  it('manuales: una oficial o dos independientes', () => {
    const base = { kind: 'argentine-date' as const, origin: 'manual' as const };
    const official = makeSource({ provider: 'official', publisher: 'argentina.gob.ar' });
    const a = makeSource({
      provider: 'press',
      publisher: 'pagina12.com.ar',
      reference: 'https://a',
    });
    const b = makeSource({ provider: 'press', publisher: 'clarin.com', reference: 'https://b' });
    const sameArticle = makeSource({
      provider: 'press',
      publisher: 'lanacion.com.ar',
      reference: 'https://a',
    });
    const social = makeSource({ provider: 'social', publisher: 'x.com', reference: 'https://x' });
    const anon = makeSource({ provider: 'press', publisher: undefined, reference: 'nota impresa' });
    expect(evidenceProblems(makeEphemeris({ ...base, sources: [official] }), 'mati')).toEqual([]);
    expect(evidenceProblems(makeEphemeris({ ...base, sources: [a, b] }), 'mati')).toEqual([]);
    expect(evidenceProblems(makeEphemeris({ ...base, sources: [a, sameArticle] }), 'mati')).toEqual(
      ['insufficient-independent-sources'],
    );
    expect(evidenceProblems(makeEphemeris({ ...base, sources: [a, social] }), 'mati')).toEqual([
      'insufficient-independent-sources',
    ]);
    expect(evidenceProblems(makeEphemeris({ ...base, sources: [a, anon] }), 'mati')).toEqual([
      'independence-unknown',
    ]);
    expect(evidenceProblems(makeEphemeris({ ...base, sources: [a, b, anon] }), 'mati')).toEqual([]);
  });

  it('dos citas del mismo artículo no son independientes aunque cambie el texto', () => {
    const base = { kind: 'argentine-date' as const, origin: 'manual' as const };
    const first = makeSource({
      provider: 'press',
      publisher: 'Diario',
      reference: 'https://www.Diario.example/nota?utm_source=x',
    });
    const second = makeSource({
      provider: 'press',
      publisher: 'Diario Example',
      reference: 'http://diario.example/nota/#comentarios',
    });
    const other = makeSource({
      provider: 'press',
      publisher: 'Diario',
      reference: 'https://otro.example/nota',
    });
    expect(evidenceProblems(makeEphemeris({ ...base, sources: [first, second] }), 'mati')).toEqual([
      'insufficient-independent-sources',
    ]);
    expect(evidenceProblems(makeEphemeris({ ...base, sources: [first, other] }), 'mati')).toEqual(
      [],
    );
  });

  it('una fuente sin aspecto no contradice la publicación original', () => {
    const later = makeSource({
      provider: 'wikidata',
      reference: 'https://www.wikidata.org/wiki/Q100#P577',
      value: { year: 1998, month: 3, day: 2, precision: 'day' },
      aspect: undefined,
    });
    expect(evidenceProblems(makeEphemeris({ sources: [mb, wd, later] }), 'system')).toEqual([]);
  });

  it('duelo o memoria: solo Mati la verifica', () => {
    const eph = makeEphemeris({ kind: 'death', mourning: true, sources: [mb, wd] });
    expect(evidenceProblems(eph, 'system')).toEqual(['mourning']);
    expect(evidenceProblems(eph, 'mati')).toEqual([]);
  });
});

describe('transiciones', () => {
  const good = makeEphemeris({
    sources: [makeSource({ provider: 'musicbrainz' }), makeSource({ provider: 'wikidata' })],
  });

  it('pendiente → verificada automática con evidencia suficiente', () => {
    const next = transition(good, 'verified', { actor: 'system', now: NOW });
    expect(next).toMatchObject({
      status: 'verified',
      statusBasis: 'automatic',
      verifiedAt: NOW.toISOString(),
      reviewAfter: '2027-01-12',
      reviewReasons: [],
    });
  });

  it('sin evidencia no se verifica, aunque lo pida Mati', () => {
    const weak = makeEphemeris({ sources: [makeSource({ provider: 'musicbrainz' })] });
    expect(() => transition(weak, 'verified', { actor: 'mati', now: NOW })).toThrow(
      expect.objectContaining({ code: 'EVIDENCE_INSUFFICIENT' }),
    );
  });

  it('rechazar y reabrir son decisiones de Mati', () => {
    expect(() => transition(good, 'rejected', { actor: 'system', now: NOW })).toThrow(
      expect.objectContaining({ code: 'INVALID_TRANSITION' }),
    );
    const rejected = transition(good, 'rejected', { actor: 'mati', now: NOW });
    expect(rejected).toMatchObject({ status: 'rejected', statusBasis: 'mati' });
    expect(rejected.verifiedAt).toBeUndefined();
    const reopened = transition(rejected, 'pending', { actor: 'mati', now: NOW });
    expect(reopened).toMatchObject({ status: 'pending', statusBasis: 'mati' });
  });

  it('un proceso automático no cambia una decisión de Mati', () => {
    const decided = transition(good, 'verified', { actor: 'mati', now: NOW });
    expect(() => transition(decided, 'pending', { actor: 'system', now: NOW })).toThrow(
      expect.objectContaining({ code: 'INVALID_TRANSITION' }),
    );
  });

  it('no hay transición al mismo estado', () => {
    expect(() => transition(good, 'pending', { actor: 'mati', now: NOW })).toThrow(
      expect.objectContaining({ code: 'INVALID_TRANSITION' }),
    );
  });
});

describe('reverificación', () => {
  const verified = transition(
    makeEphemeris({
      sources: [makeSource({ provider: 'musicbrainz' }), makeSource({ provider: 'wikidata' })],
    }),
    'verified',
    { actor: 'system', now: new Date('2026-11-01T00:00:00Z') },
  );

  it('confirmada: renueva verifiedAt y reviewAfter', () => {
    const { next, lostValidity } = applyCheck(verified, { outcome: 'confirmed' }, NOW);
    expect(lostValidity).toBe(false);
    expect(next).toMatchObject({
      status: 'verified',
      verifiedAt: NOW.toISOString(),
      reviewAfter: '2027-01-12',
      lastCheck: { at: NOW.toISOString(), outcome: 'confirmed' },
    });
  });

  it('confirmada con fuentes que contradicen el registro: no renueva y pierde validez', () => {
    const moved = makeSource({
      provider: 'wikidata',
      reference: 'https://www.wikidata.org/wiki/Q100#P577',
      value: { year: 1998, month: 3, day: 2, precision: 'day' },
    });
    const withMoved = { ...verified, sources: [...verified.sources, moved] };
    const { next, lostValidity } = applyCheck(withMoved, { outcome: 'confirmed' }, NOW);
    expect(lostValidity).toBe(true);
    expect(next).toMatchObject({
      status: 'pending',
      reviewReasons: ['contradicted'],
      lastCheck: { outcome: 'contradicted', detail: 'sources-disagree' },
    });
    expect(next.verifiedAt).toBeUndefined();
  });

  it('proveedor no disponible: no cambia el estado ni las fechas', () => {
    const { next, lostValidity } = applyCheck(verified, { outcome: 'unavailable' }, NOW);
    expect(lostValidity).toBe(false);
    expect(next.status).toBe('verified');
    expect(next.verifiedAt).toBe(verified.verifiedAt);
    expect(next.lastCheck?.outcome).toBe('unavailable');
  });

  it('contradicción confirmada: vuelve a pendiente y pierde validez', () => {
    const { next, lostValidity } = applyCheck(
      verified,
      { outcome: 'contradicted', detail: 'otra fecha' },
      NOW,
    );
    expect(lostValidity).toBe(true);
    expect(next).toMatchObject({ status: 'pending', reviewReasons: ['contradicted'] });
    expect(next.verifiedAt).toBeUndefined();
  });

  it('sobre una decisión de Mati solo registra el resultado y lo marca para revisión', () => {
    const decided = { ...verified, statusBasis: 'mati' as const };
    const { next, lostValidity } = applyCheck(decided, { outcome: 'contradicted' }, NOW);
    expect(lostValidity).toBe(false);
    expect(next.status).toBe('verified');
    expect(next.reviewReasons).toEqual(['contradicted']);
  });
});

describe('excepciones E-1 y E-2', () => {
  const base = makeEphemeris({
    month: 5,
    day: 21,
    year: 1997,
    status: 'verified',
    entities: { artistIds: ['art_foo'], workIds: ['wrk_foo'], musicbrainz: [], wikidata: [] },
    sources: [makeSource({ provider: 'musicbrainz' }), makeSource({ provider: 'wikidata' })],
    priorities: { '2027': { level: 'P1', basis: 'mati', rule: 'mati' } },
  });

  it('E-1 válida: P1 verificada con ocurrencia exacta en la fecha', () => {
    expect(exceptionSupport(base, 'E-1', '2027-05-21', { workId: 'wrk_foo' })).toEqual({
      ok: true,
      problems: [],
    });
  });

  it('E-1 rechaza pendientes, otra fecha, otra prioridad u otra canción', () => {
    expect(
      exceptionSupport({ ...base, status: 'pending' }, 'E-1', '2027-05-21').problems,
    ).toContain('not-verified');
    expect(exceptionSupport(base, 'E-1', '2027-05-22').problems).toContain('no-occurrence');
    expect(exceptionSupport(base, 'E-1', '2028-05-21').problems).toContain('priority');
    expect(
      exceptionSupport(base, 'E-1', '2027-05-21', { artistId: 'art_otro', workId: 'wrk_otro' })
        .problems,
    ).toContain('unrelated');
  });

  it('E-2: P0 u oportunidad editorial verificada con evidencia suficiente', () => {
    const news = makeEphemeris({
      kind: 'music-event',
      origin: 'manual',
      recurrence: 'once',
      month: 3,
      day: 2,
      year: 2027,
      status: 'verified',
      sources: [
        makeSource({
          provider: 'official',
          publisher: 'banda.com',
          value: { year: 2027, month: 3, day: 2, precision: 'day' },
        }),
      ],
      priorities: { '2027': { level: 'P0', basis: 'mati', rule: 'mati' } },
    });
    expect(exceptionSupport(news, 'E-2', '2027-03-02').ok).toBe(true);
    expect(exceptionSupport(news, 'E-1', '2027-03-02').problems).toContain('priority');
    const weak = {
      ...news,
      sources: [
        makeSource({
          provider: 'press',
          publisher: 'a.com',
          value: { year: 2027, month: 3, day: 2, precision: 'day' },
        }),
      ],
    };
    expect(exceptionSupport(weak, 'E-2', '2027-03-02').problems).toContain('evidence');
    const opportunity = {
      ...news,
      kind: 'editorial-opportunity' as const,
      priorities: { '2027': { level: 'P2' as const, basis: 'mati' as const, rule: 'mati' } },
    };
    expect(exceptionSupport(opportunity, 'E-2', '2027-03-02').ok).toBe(true);
  });
});

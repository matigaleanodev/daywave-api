/** Fixtures compartidas de efemérides (sesión 08). Datos sintéticos: no son hechos verificados. */
import { ephemerisId, type Ephemeris, type EphemerisSource } from '../../src/ephemeris/model.ts';

export const RETRIEVED_AT = '2026-12-01T00:00:00.000Z';

export function makeSource(overrides: Partial<EphemerisSource> = {}): EphemerisSource {
  const provider = overrides.provider ?? 'musicbrainz';
  return {
    provider,
    reference: `https://${provider}.example/ref`,
    publisher: `${provider}.example`,
    value: { year: 1997, month: 5, day: 21, precision: 'day' },
    aspect: 'original-release',
    retrievedAt: RETRIEVED_AT,
    ...overrides,
  };
}

/** Aniversario de obra pendiente, 21/5/1997, sin fuentes salvo que se indiquen. */
export function makeEphemeris(overrides: Partial<Ephemeris> = {}): Ephemeris {
  const identity = overrides.identity ?? `work|wrk_fixture${overrides.kind ?? ''}|release`;
  return {
    id: ephemerisId(identity),
    identity,
    kind: 'work-anniversary',
    label: 'Aniversario sintético',
    month: 5,
    day: 21,
    year: 1997,
    precision: 'day',
    recurrence: 'annual',
    entities: { artistIds: [], workIds: ['wrk_fixture'], musicbrainz: [], wikidata: [] },
    sources: [],
    status: 'pending',
    statusBasis: 'automatic',
    reviewReasons: [],
    mourning: false,
    priorities: {},
    origin: 'collector',
    revision: 1,
    createdAt: RETRIEVED_AT,
    updatedAt: RETRIEVED_AT,
    ...overrides,
  };
}

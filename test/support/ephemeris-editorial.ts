/** Efemérides sembradas en la tabla editorial en memoria para probar su uso editorial. */
import {
  EPHEMERIS_ID_PARTITION,
  EPHEMERIS_PARTITION,
  sortKeyOf,
  type Ephemeris,
} from '../../src/ephemeris/model.ts';
import type { EditorialStore } from '../../src/editorial/store.ts';
import { makeEphemeris, makeSource } from './ephemeris.ts';

/** Aniversario 30 de `wrk_<n>` (21/5/1997), verificado por MusicBrainz y Wikidata, P1 en 2027. */
export function verifiedEphemeris(n: number, overrides: Partial<Ephemeris> = {}): Ephemeris {
  return makeEphemeris({
    identity: `work|wrk_${n}|release`,
    status: 'verified',
    verifiedAt: '2026-12-01T00:00:00.000Z',
    reviewAfter: '2026-12-31',
    entities: { artistIds: [], workIds: [`wrk_${n}`], musicbrainz: [], wikidata: [] },
    sources: [makeSource(), makeSource({ provider: 'wikidata' })],
    priorities: { '2027': { level: 'P1', basis: 'mati', rule: 'mati' } },
    ...overrides,
  });
}

/** Guarda la efeméride y su puntero por id, como lo hace el repositorio del hilo 1. */
export async function seedEphemeris(store: EditorialStore, eph: Ephemeris) {
  const key = sortKeyOf(eph);
  const [current, pointer] = await Promise.all([
    store.get(EPHEMERIS_PARTITION, key),
    store.get(EPHEMERIS_ID_PARTITION, eph.id),
  ]);
  await store.transact([
    {
      type: 'put',
      item: { pk: EPHEMERIS_PARTITION, date: key, version: (current?.version ?? 0) + 1, data: eph },
    },
    {
      type: 'put',
      item: {
        pk: EPHEMERIS_ID_PARTITION,
        date: eph.id,
        version: (pointer?.version ?? 0) + 1,
        data: { key },
      },
    },
  ]);
  return eph;
}

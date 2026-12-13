import type { SourceResult } from '../../../../src/catalog/sources/http.ts';
import type { MbFirstRelease, MbLifeSpan } from '../../../../src/catalog/sources/musicbrainz.ts';
import type {
  DateProperty,
  MbEntityKind,
  WikidataDatedEntity,
  WikidataDatedStatement,
} from '../../../../src/catalog/sources/wikidata.ts';
import type { CollectorSources } from '../../../../src/ephemeris/collect/probe.ts';

export const RETRIEVED = '2026-12-13T12:00:00.000Z';
const ok = <T>(data: T): SourceResult<T> => ({
  status: 'ok',
  data,
  url: 'https://x.test',
  retrievedAt: RETRIEVED,
});
const missing = <T>(): SourceResult<T> => ({
  status: 'missing',
  url: 'https://x.test',
  retrievedAt: RETRIEVED,
});
const broken = <T>(): SourceResult<T> => ({
  status: 'error',
  url: 'https://x.test',
  error: 'HTTP 503',
});

export interface FakeWorld {
  lifeSpans?: Record<string, MbLifeSpan>;
  firstReleases?: Record<string, MbFirstRelease>;
  /** Por MBID; las declaraciones de cada entidad. */
  wikidata?: Record<string, WikidataDatedEntity>;
  down?: { musicbrainz?: boolean; wikidata?: boolean };
}

/** Fuentes sintéticas en memoria; cuentan cada pedido como lo haría el cliente HTTP. */
export function fakeSources(world: FakeWorld) {
  const calls: string[] = [];
  const sources: CollectorSources = {
    musicbrainz: {
      async artistLifeSpan(mbid) {
        calls.push(`mb:artist:${mbid}`);
        if (world.down?.musicbrainz) return broken();
        const found = world.lifeSpans?.[mbid];
        return found ? ok(found) : missing();
      },
      async releaseGroupDate(mbid) {
        calls.push(`mb:release-group:${mbid}`);
        if (world.down?.musicbrainz) return broken();
        const found = world.firstReleases?.[mbid];
        return found ? ok(found) : missing();
      },
      async recordingFirstRelease(mbid) {
        calls.push(`mb:recording:${mbid}`);
        if (world.down?.musicbrainz) return broken();
        const found = world.firstReleases?.[mbid];
        return found ? ok(found) : missing();
      },
    },
    wikidata: {
      async datedStatements(
        kind: MbEntityKind,
        mbids: readonly string[],
        props: readonly DateProperty[],
      ) {
        calls.push(`wd:${kind}:${mbids.length}`);
        if (world.down?.wikidata) return broken();
        const entries = Object.fromEntries(
          mbids.flatMap((mbid) => {
            const entity = world.wikidata?.[mbid];
            if (!entity) return [];
            return [
              [
                mbid,
                {
                  ...entity,
                  statements: entity.statements.filter((s) => props.includes(s.property)),
                },
              ],
            ];
          }),
        );
        return Object.keys(entries).length === 0 ? missing() : ok(entries);
      },
    },
  };
  return { sources, calls };
}

export const wdDate = (
  item: string,
  property: DateProperty,
  time: string,
  overrides: Partial<WikidataDatedStatement> = {},
): WikidataDatedStatement => ({
  item,
  property,
  statement: `${item}-${property}-${time}`,
  time,
  precision: 11,
  rank: 'normal',
  references: [{ statedIn: 'Q36578' }],
  ...overrides,
});

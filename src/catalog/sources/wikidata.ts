import { mapResult, type SourceHttp, type SourceResult } from './http.ts';

export const WIKIDATA_SPARQL_URL = 'https://query.wikidata.org/sparql';
const MBID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface WikidataSong {
  item: string;
  /** Publicación más antigua registrada (`YYYY-MM-DD`). */
  date?: string;
  genres: string[];
  /** Otros ítems enlazados a la misma obra o grabación (p. ej. versiones). */
  otherItems: string[];
}

/** Entidad de MusicBrainz y la propiedad de Wikidata que guarda su identificador. */
const MBID_PROPERTY = {
  artist: 'P434',
  work: 'P435',
  'release-group': 'P436',
  recording: 'P4404',
} as const;
export type MbEntityKind = keyof typeof MBID_PROPERTY;

/** Nacimiento, muerte y fecha de publicación. */
export type DateProperty = 'P569' | 'P570' | 'P577';

/** Máximo de identificadores por consulta SPARQL: acota el tamaño de cada pedido. */
export const WIKIDATA_BATCH = 50;

export interface WikidataReference {
  /** Ítem de la obra citada (`stated in`, P248). */
  statedIn?: string;
  /** URL citada (P854). */
  url?: string;
}

/** Una declaración de fecha con lo necesario para juzgarla: precisión, calendario y referencias. */
export interface WikidataDatedStatement {
  item: string;
  property: DateProperty;
  statement: string;
  time?: string;
  precision?: number;
  calendar?: string;
  rank: 'preferred' | 'normal';
  references: WikidataReference[];
  /** Lugar de publicación (P291) cuando la fecha es la de un país. */
  place?: string;
}

export interface WikidataDatedEntity {
  /** Ítems que tienen ese MBID: más de uno es una identidad ambigua. */
  items: string[];
  statements: WikidataDatedStatement[];
}

const entityId = (uri: string) => uri.split('/').pop() ?? uri;

export function createWikidata(http: SourceHttp) {
  return {
    /**
     * Fechas de las entidades con esos MBID, en una sola consulta. Solo se cruza por identificador,
     * nunca por nombre. Las declaraciones obsoletas no cuentan.
     */
    async datedStatements(
      kind: MbEntityKind,
      mbids: readonly string[],
      properties: readonly DateProperty[],
    ): Promise<SourceResult<Record<string, WikidataDatedEntity>>> {
      if (mbids.length > WIKIDATA_BATCH) {
        throw new Error(`Wikidata: como máximo ${WIKIDATA_BATCH} identificadores por consulta`);
      }
      const valid = [...new Set(mbids.filter((mbid) => MBID.test(mbid)))];
      const props = [...new Set(properties)].filter((p) => /^P(569|570|577)$/.test(p));
      if (valid.length === 0 || props.length === 0) {
        return { status: 'missing', url: WIKIDATA_SPARQL_URL, retrievedAt: '' };
      }
      const query = `SELECT ?mbid ?item ?prop ?st ?time ?precision ?calendar ?rank ?ref ?statedIn ?refUrl ?place WHERE {
        VALUES ?mbid { ${valid.map((mbid) => `"${mbid}"`).join(' ')} }
        ?item wdt:${MBID_PROPERTY[kind]} ?mbid .
        VALUES (?prop ?p ?psv) { ${props.map((p) => `("${p}" p:${p} psv:${p})`).join(' ')} }
        ?item ?p ?st . ?st wikibase:rank ?rank . ?st ?psv ?value .
        ?value wikibase:timeValue ?time ; wikibase:timePrecision ?precision ;
          wikibase:timeCalendarModel ?calendar .
        OPTIONAL { ?st prov:wasDerivedFrom ?ref .
          OPTIONAL { ?ref pr:P248 ?statedIn } OPTIONAL { ?ref pr:P854 ?refUrl } }
        OPTIONAL { ?st pq:P291 ?place }
      }`;
      const result = await http.get<{
        results?: { bindings?: Record<string, { value: string }>[] };
      }>(`${WIKIDATA_SPARQL_URL}?${new URLSearchParams({ query, format: 'json' })}`);
      return mapResult(result, ({ results }) => {
        const rows = results?.bindings ?? [];
        if (rows.length === 0) return undefined;
        const entities: Record<string, WikidataDatedEntity> = {};
        const byStatement = new Map<string, WikidataDatedStatement>();
        const references = new Map<WikidataDatedStatement, Map<string, WikidataReference>>();
        for (const row of rows) {
          const mbid = row.mbid?.value;
          const item = row.item && entityId(row.item.value);
          if (!mbid || !item) continue;
          const entity = (entities[mbid] ??= { items: [], statements: [] });
          if (!entity.items.includes(item)) entity.items.push(item);
          const statement = row.st?.value;
          const property = row.prop?.value as DateProperty | undefined;
          const rank = row.rank?.value.split('#').pop();
          if (!statement || !property || rank === 'DeprecatedRank') continue;
          const key = `${mbid}\u0000${statement}`;
          let entry = byStatement.get(key);
          if (!entry) {
            entry = {
              item,
              property,
              statement: entityId(statement),
              ...(row.time && { time: row.time.value }),
              ...(row.precision && { precision: Number(row.precision.value) }),
              ...(row.calendar && { calendar: row.calendar.value }),
              rank: rank === 'PreferredRank' ? 'preferred' : 'normal',
              references: [],
              ...(row.place && { place: entityId(row.place.value) }),
            };
            byStatement.set(key, entry);
            references.set(entry, new Map());
            entity.statements.push(entry);
          }
          if (row.ref) {
            const refs = references.get(entry)!;
            const reference = refs.get(row.ref.value) ?? {};
            if (row.statedIn) reference.statedIn = entityId(row.statedIn.value);
            if (row.refUrl) reference.url = row.refUrl.value;
            refs.set(row.ref.value, reference);
          }
        }
        for (const [entry, refs] of references) {
          entry.references = [...refs.values()].filter((r) => r.statedIn || r.url);
        }
        return entities;
      });
    },

    async song(mbids: {
      work?: string | undefined;
      recording?: string | undefined;
    }): Promise<SourceResult<WikidataSong>> {
      const clauses = [
        mbids.work && MBID.test(mbids.work) ? `{ ?item wdt:P435 "${mbids.work}" }` : undefined,
        mbids.recording && MBID.test(mbids.recording)
          ? `{ ?item wdt:P4404 "${mbids.recording}" }`
          : undefined,
      ].filter(Boolean);
      if (clauses.length === 0) {
        return { status: 'missing', url: WIKIDATA_SPARQL_URL, retrievedAt: '' };
      }
      const query = `SELECT ?item ?date ?genreLabel WHERE { ${clauses.join(' UNION ')}
        OPTIONAL { ?item wdt:P577 ?date } OPTIONAL { ?item wdt:P136 ?genre }
        SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } }`;
      const result = await http.get<{
        results?: { bindings?: Record<string, { value: string }>[] };
      }>(`${WIKIDATA_SPARQL_URL}?${new URLSearchParams({ query, format: 'json' })}`);
      return mapResult(result, ({ results }) => {
        const rows = results?.bindings ?? [];
        const items = [...new Set(rows.flatMap((r) => r.item?.value.split('/').pop() ?? []))];
        // El ítem más antiguo (Q más bajo) suele ser el de la canción original.
        items.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
        const [item, ...otherItems] = items;
        if (!item) return undefined;
        const own = rows.filter((row) => row.item?.value.endsWith(`/${item}`));
        const date = own.flatMap((r) => r.date?.value.slice(0, 10) ?? []).sort()[0];
        return {
          item,
          ...(date && { date }),
          genres: [...new Set(own.flatMap((r) => r.genreLabel?.value ?? []))].sort(),
          otherItems,
        };
      });
    },
  };
}
export type Wikidata = ReturnType<typeof createWikidata>;

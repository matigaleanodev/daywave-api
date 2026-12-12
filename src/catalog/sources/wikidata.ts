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

export function createWikidata(http: SourceHttp) {
  return {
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

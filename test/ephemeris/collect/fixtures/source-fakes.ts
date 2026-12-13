import { createSourceHttp, type SourceHttpOptions } from '../../../../src/catalog/sources/http.ts';

/** Identificadores sintéticos: ninguna respuesta de estas pruebas sale de un proveedor real. */
export const MB_PERSON = '11111111-2222-3333-4444-000000000001';
export const MB_GROUP = '11111111-2222-3333-4444-000000000002';
export const MB_RECORDING = 'aaaaaaaa-2222-3333-4444-000000000001';
export const MB_WORK = 'bbbbbbbb-2222-3333-4444-000000000001';
export const MB_RELEASE_GROUP = 'cccccccc-2222-3333-4444-000000000001';

export interface Reply {
  status?: number;
  body?: unknown;
  text?: string;
}

/** Cliente de fuentes con respuestas por URL; lo no previsto responde 404. */
export function fakeHttp(
  route: (url: URL) => Reply | undefined,
  options: Partial<SourceHttpOptions> = {},
) {
  const calls: string[] = [];
  let time = 0;
  const client = createSourceHttp({
    userAgent: 'pruebas/1 ( ejemplo@example.test )',
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    fetch: async (input) => {
      calls.push(String(input));
      const reply = route(new URL(String(input))) ?? { status: 404 };
      return new Response(reply.text ?? JSON.stringify(reply.body ?? {}), {
        status: reply.status ?? 200,
      });
    },
    ...options,
  });
  return { client, calls, elapsed: () => time };
}

export interface SparqlRow {
  mbid: string;
  item: string;
  prop: 'P569' | 'P570' | 'P577';
  st: string;
  time?: string;
  precision?: number;
  calendar?: string;
  rank?: 'preferred' | 'normal' | 'deprecated';
  ref?: string;
  statedIn?: string;
  refUrl?: string;
  place?: string;
}

const WD = 'http://www.wikidata.org/entity/';

/** Respuesta SPARQL con la forma que da query.wikidata.org. */
export function sparql(rows: SparqlRow[]) {
  return {
    results: {
      bindings: rows.map((row) => ({
        mbid: { value: row.mbid },
        item: { value: `${WD}${row.item}` },
        prop: { value: row.prop },
        st: { value: `${WD}statement/${row.st}` },
        ...(row.time && { time: { value: row.time } }),
        ...(row.precision !== undefined && { precision: { value: String(row.precision) } }),
        calendar: { value: row.calendar ?? `${WD}Q1985727` },
        rank: { value: `http://wikiba.se/ontology#${capital(row.rank ?? 'normal')}Rank` },
        ...(row.ref && { ref: { value: `http://www.wikidata.org/reference/${row.ref}` } }),
        ...(row.statedIn && { statedIn: { value: `${WD}${row.statedIn}` } }),
        ...(row.refUrl && { refUrl: { value: row.refUrl } }),
        ...(row.place && { place: { value: `${WD}${row.place}` } }),
      })),
    },
  };
}
const capital = (value: string) => value[0]!.toUpperCase() + value.slice(1);

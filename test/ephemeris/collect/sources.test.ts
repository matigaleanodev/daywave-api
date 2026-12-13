import { describe, expect, it } from 'vitest';
import { createMusicBrainz } from '../../../src/catalog/sources/musicbrainz.ts';
import { createWikidata } from '../../../src/catalog/sources/wikidata.ts';
import {
  fakeHttp,
  MB_GROUP,
  MB_PERSON,
  MB_RECORDING,
  MB_RELEASE_GROUP,
  MB_WORK,
  sparql,
} from './fixtures/source-fakes.ts';

describe('MusicBrainz: fechas para efemérides', () => {
  it('trae tipo y fechas de vida del artista tal como vienen', async () => {
    const { client, calls } = fakeHttp(() => ({
      body: {
        id: MB_PERSON,
        name: 'Persona',
        type: 'Person',
        'life-span': { begin: '1962-03', end: '2011-07-23', ended: true },
      },
    }));
    expect(await createMusicBrainz(client).artistLifeSpan(MB_PERSON)).toMatchObject({
      status: 'ok',
      data: { mbid: MB_PERSON, type: 'Person', begin: '1962-03', end: '2011-07-23' },
    });
    expect(calls[0]).toContain(`/artist/${MB_PERSON}`);
  });

  it('un grupo devuelve su tipo para que no se lo trate como nacimiento', async () => {
    const { client } = fakeHttp(() => ({
      body: { id: MB_GROUP, name: 'Grupo', type: 'Group', 'life-span': { begin: '1983' } },
    }));
    expect(await createMusicBrainz(client).artistLifeSpan(MB_GROUP)).toMatchObject({
      data: { type: 'Group', begin: '1983' },
    });
  });

  it('primera publicación de un grupo de lanzamientos y de una grabación', async () => {
    const { client } = fakeHttp((url) =>
      url.pathname.includes('/release-group/')
        ? { body: { id: MB_RELEASE_GROUP, title: 'Álbum', 'first-release-date': '1991-09-24' } }
        : { body: { id: MB_RECORDING, title: 'Canción', 'first-release-date': '1992-03' } },
    );
    const mb = createMusicBrainz(client);
    expect(await mb.releaseGroupDate(MB_RELEASE_GROUP)).toMatchObject({
      status: 'ok',
      data: { mbid: MB_RELEASE_GROUP, title: 'Álbum', firstReleaseDate: '1991-09-24' },
    });
    expect(await mb.recordingFirstRelease(MB_RECORDING)).toMatchObject({
      status: 'ok',
      data: { mbid: MB_RECORDING, firstReleaseDate: '1992-03' },
    });
  });

  it('sin fecha publicada no inventa una', async () => {
    const { client } = fakeHttp(() => ({ body: { id: MB_RECORDING, title: 'Canción' } }));
    const result = await createMusicBrainz(client).recordingFirstRelease(MB_RECORDING);
    expect(result.status).toBe('ok');
    expect(result.status === 'ok' && result.data).not.toHaveProperty('firstReleaseDate');
  });

  it('no consulta con un identificador inválido', async () => {
    const { client, calls } = fakeHttp(() => ({ body: {} }));
    expect((await createMusicBrainz(client).artistLifeSpan('../x')).status).toBe('missing');
    expect(calls).toHaveLength(0);
  });
});

describe('Wikidata: fechas con precisión y referencias', () => {
  it('agrupa por MBID, conserva precisión, calendario, rango y referencias', async () => {
    const { client, calls } = fakeHttp(() => ({
      body: sparql([
        {
          mbid: MB_PERSON,
          item: 'Q100',
          prop: 'P569',
          st: 's1',
          time: '+1962-03-12T00:00:00Z',
          precision: 11,
          ref: 'r1',
          statedIn: 'Q36578',
        },
        {
          mbid: MB_PERSON,
          item: 'Q100',
          prop: 'P569',
          st: 's1',
          time: '+1962-03-12T00:00:00Z',
          precision: 11,
          ref: 'r2',
          refUrl: 'https://example.org/bio',
        },
        {
          mbid: MB_PERSON,
          item: 'Q100',
          prop: 'P570',
          st: 's2',
          time: '+2011-01-01T00:00:00Z',
          precision: 9,
        },
      ]),
    }));
    const result = await createWikidata(client).datedStatements(
      'artist',
      [MB_PERSON],
      ['P569', 'P570'],
    );
    expect(result.status).toBe('ok');
    const entry = result.status === 'ok' ? result.data[MB_PERSON] : undefined;
    expect(entry?.items).toEqual(['Q100']);
    expect(entry?.statements).toEqual([
      expect.objectContaining({
        item: 'Q100',
        property: 'P569',
        time: '+1962-03-12T00:00:00Z',
        precision: 11,
        rank: 'normal',
        references: [{ statedIn: 'Q36578' }, { url: 'https://example.org/bio' }],
      }),
      expect.objectContaining({ property: 'P570', precision: 9, references: [] }),
    ]);
    const query = new URL(calls[0]!).searchParams.get('query')!;
    expect(query).toContain('wdt:P434');
    expect(query).toContain(`"${MB_PERSON}"`);
  });

  it('descarta declaraciones obsoletas (rango deprecated)', async () => {
    const { client } = fakeHttp(() => ({
      body: sparql([
        {
          mbid: MB_PERSON,
          item: 'Q100',
          prop: 'P569',
          st: 's1',
          time: '+1960-01-01T00:00:00Z',
          precision: 11,
          rank: 'deprecated',
        },
      ]),
    }));
    const result = await createWikidata(client).datedStatements('artist', [MB_PERSON], ['P569']);
    expect(result.status === 'ok' && result.data[MB_PERSON]?.statements).toEqual([]);
  });

  it('usa la propiedad de MusicBrainz que corresponde a cada entidad', async () => {
    const { client, calls } = fakeHttp(() => ({ body: sparql([]) }));
    const wikidata = createWikidata(client);
    await wikidata.datedStatements('work', [MB_WORK], ['P577']);
    await wikidata.datedStatements('recording', [MB_RECORDING], ['P577']);
    await wikidata.datedStatements('release-group', [MB_RELEASE_GROUP], ['P577']);
    const props = calls.map(
      (url) => /wdt:(P\d+) \?mbid/.exec(new URL(url).searchParams.get('query')!)?.[1],
    );
    expect(props).toEqual(['P435', 'P4404', 'P436']);
  });

  it('conserva el lugar de publicación cuando la fecha es de un país', async () => {
    const { client } = fakeHttp(() => ({
      body: sparql([
        {
          mbid: MB_RELEASE_GROUP,
          item: 'Q7',
          prop: 'P577',
          st: 's1',
          time: '+1991-09-24T00:00:00Z',
          precision: 11,
          place: 'Q30',
        },
      ]),
    }));
    const result = await createWikidata(client).datedStatements(
      'release-group',
      [MB_RELEASE_GROUP],
      ['P577'],
    );
    expect(result.status === 'ok' && result.data[MB_RELEASE_GROUP]?.statements[0]?.place).toBe(
      'Q30',
    );
  });

  it('una consulta sin resultados es ausencia, sin pedidos para identificadores inválidos', async () => {
    const { client, calls } = fakeHttp(() => ({ body: sparql([]) }));
    const wikidata = createWikidata(client);
    expect((await wikidata.datedStatements('artist', ['" } DROP'], ['P569'])).status).toBe(
      'missing',
    );
    expect(calls).toHaveLength(0);
    expect((await wikidata.datedStatements('artist', [MB_PERSON], ['P569'])).status).toBe(
      'missing',
    );
  });

  it('acota el lote para no armar consultas masivas', async () => {
    const { client } = fakeHttp(() => ({ body: sparql([]) }));
    const many = Array.from(
      { length: 51 },
      (_, i) => `11111111-2222-3333-4444-${String(i).padStart(12, '0')}`,
    );
    await expect(createWikidata(client).datedStatements('artist', many, ['P569'])).rejects.toThrow(
      /50/,
    );
  });

  it('un fallo del proveedor llega como error, no como ausencia', async () => {
    const { client } = fakeHttp(() => ({ status: 500 }), {
      policy: { timeoutMs: 10, maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0, maxRetryAfterMs: 0 },
    });
    expect(
      (await createWikidata(client).datedStatements('artist', [MB_PERSON], ['P569'])).status,
    ).toBe('error');
  });
});

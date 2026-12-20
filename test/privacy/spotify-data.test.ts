import { describe, expect, it } from 'vitest';
import {
  findSpotifyData,
  REDACTION_MARK,
  safePath,
  stripSpotifyData,
} from '../../src/privacy/spotify-data.ts';
import {
  artistIdKey,
  artistNameKey,
  attributeValues,
  cleanTrack,
  coverUrl,
  distribution,
  idClaim,
  legacyExtra,
  legacyItems,
  legacyLink,
  legacyTrack,
  linkedEvent,
  linkRequest,
  ownEvent,
  ownLink,
  ownPlaylist,
  playlistEntry,
  publishedEvent,
  recordingClaim,
  shadowRun,
  trackId,
  trackUrl,
  without,
} from './fixtures.ts';

describe('findSpotifyData', () => {
  it('informa los campos de Spotify de una canción legada, solo rutas', () => {
    const paths = findSpotifyData(legacyTrack);
    expect(paths).toEqual(['spotifyTrackId', 'spotifyUrl', 'coverUrl', 'spotifyArtistId']);
    // Nunca devuelve valores.
    for (const value of attributeValues([legacyTrack])) {
      expect(paths.join('\n')).not.toContain(value);
    }
  });

  it('una canción y una extraordinaria nuevas o los datos propios no tienen hallazgos', () => {
    expect(findSpotifyData(cleanTrack)).toEqual([]);
    expect(findSpotifyData(ownLink)).toEqual([]);
    expect(findSpotifyData(ownEvent)).toEqual([]);
    expect(findSpotifyData(recordingClaim)).toEqual([]);
    expect(findSpotifyData(artistNameKey)).toEqual([]);
    expect(findSpotifyData(distribution)).toEqual([]);
  });

  it('extraordinaria legada', () => {
    expect(findSpotifyData(legacyExtra)).toEqual(['spotifyTrackId', 'spotifyUrl']);
  });

  it('enlace legado: ID, URL y la disponibilidad atada al ID', () => {
    expect(findSpotifyData(legacyLink)).toEqual([
      'data.trackId',
      'data.url',
      'data.availability.trackId',
    ]);
  });

  it('en un enlace, `url` es de Spotify aunque no tenga la forma conocida', () => {
    const link = { pk: 'LINK', date: 'spotify#rec_x', data: { url: 'https://example.test/x' } };
    expect(findSpotifyData(link)).toEqual(['data.url']);
  });

  it('eventos: proyección completa en before/after e IDs sueltos de `linked`', () => {
    expect(findSpotifyData(publishedEvent)).toEqual([
      'data.before.spotifyTrackId',
      'data.before.spotifyUrl',
      'data.before.coverUrl',
      'data.before.spotifyArtistId',
      'data.after.spotifyTrackId',
      'data.after.spotifyUrl',
      'data.after.coverUrl',
      'data.after.spotifyArtistId',
    ]);
    expect(findSpotifyData(linkedEvent)).toEqual(['data.before', 'data.after']);
  });

  it('un texto en before/after de otra acción no se toma por ID', () => {
    const event = {
      pk: 'EVENT#2026',
      date: 'x',
      data: { action: 'postponed', before: 'ent_fixture', after: 'ent_other' },
    };
    expect(findSpotifyData(event)).toEqual([]);
  });

  it('resultado guardado de una orden', () => {
    expect(findSpotifyData(linkRequest)).toEqual([
      'data.result.data.trackId',
      'data.result.data.url',
    ]);
  });

  it('playlist anual propia: conserva playlistId y url (excepción de Mati)', () => {
    expect(findSpotifyData(ownPlaylist)).toEqual([]);
    // La excepción no alcanza a otros campos del ítem...
    expect(findSpotifyData({ ...ownPlaylist, coverUrl: coverUrl(2) })).toEqual(['coverUrl']);
    // ...ni a la misma URL en otra partición.
    expect(findSpotifyData({ ...ownPlaylist, pk: 'CONFIG' })).toEqual(['url']);
  });

  it('entradas de playlist: ID de la fecha y sobrantes', () => {
    expect(findSpotifyData(playlistEntry)).toEqual(['spotifyTrackId', 'leftovers']);
  });

  it('reservas legadas por ID de Spotify: la clave es el dato', () => {
    expect(findSpotifyData(idClaim)).toEqual(['date']);
    expect(findSpotifyData(artistIdKey)).toEqual(['date']);
    // Fuera de CLAIM y ARTIST, `id#` no se presume de Spotify.
    expect(findSpotifyData({ pk: 'XREF', date: 'id#whatever' })).toEqual([]);
  });

  it('valores con forma de Spotify en cualquier lugar, también en listas', () => {
    const item = {
      pk: 'NOTE',
      date: 'n1',
      data: {
        links: ['https://daywave.example/a', trackUrl(1)],
        uriText: `spotify:track:${trackId(2)}`,
        image: { src: coverUrl(3) },
        mosaic: 'https://mosaic.scdn.co/640/x',
        api: 'https://api.spotify.com/v1/tracks/x',
        text: 'Spotify is mentioned but not linked',
      },
    };
    expect(findSpotifyData(item)).toEqual([
      'data.links[1]',
      'data.uriText',
      'data.image.src',
      'data.mosaic',
      'data.api',
    ]);
  });

  it('criterio por tipo: popularity numérica y uri de texto', () => {
    expect(findSpotifyData({ popularity: 71, uri: 'x' })).toEqual(['popularity', 'uri']);
    expect(findSpotifyData(shadowRun)).toEqual([]);
    expect(findSpotifyData({ external_urls: {}, is_playable: true, album_type: 'album' })).toEqual([
      'external_urls',
      'is_playable',
      'album_type',
    ]);
  });

  it('la marca de depuración y los textos sueltos', () => {
    expect(findSpotifyData({ [REDACTION_MARK]: '2026-12-20T00:00:00.000Z' })).toEqual([]);
    expect(findSpotifyData(trackUrl(1), 'root')).toEqual(['root']);
    expect(findSpotifyData(legacyTrack, 'Items[0]')[0]).toBe('Items[0].spotifyTrackId');
  });
});

describe('stripSpotifyData', () => {
  it('quita exactamente lo que el detector informa y no muta el original', () => {
    for (const item of legacyItems) {
      const before = structuredClone(item);
      const clean = stripSpotifyData(item);
      expect(item).toEqual(before);
      // Las claves de reservas legadas no se reescriben: se borra el ítem (ver purge).
      if (item === idClaim || item === artistIdKey) continue;
      expect(findSpotifyData(clean)).toEqual([]);
    }
    expect(stripSpotifyData(legacyTrack)).toEqual(
      without(legacyTrack, 'spotifyTrackId', 'spotifyUrl', 'coverUrl', 'spotifyArtistId'),
    );
    expect(stripSpotifyData(linkedEvent).data).not.toHaveProperty('before');
    expect(stripSpotifyData(ownPlaylist)).toEqual(ownPlaylist);
  });
});
describe('safePath', () => {
  it('deja nombres de campo e índices genéricos y oculta claves dinámicas', () => {
    expect(safePath('data.before.spotifyTrackId')).toBe('data.before.spotifyTrackId');
    expect(safePath('[3].leftovers[0]')).toBe('[].leftovers[]');
    expect(safePath(`rec_fixture000001.trackId`)).toBe('<key>.trackId');
    // Un ID de 22 letras sin dígitos tampoco pasa como nombre de campo.
    expect(safePath(`links.${'q'.repeat(22)}`)).toBe('links.<key>');
    expect(safePath(`links.${trackId(1)}[2]`)).toBe('links.<key>[]');
  });
});

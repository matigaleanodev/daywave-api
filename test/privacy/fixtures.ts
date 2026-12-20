/** Ítems sintéticos con la forma de producción anterior: ningún dato real de Spotify. */
export const trackId = (n: number) => `${'x'.repeat(21)}${n}`;
export const artistId = (n: number) => `${'a'.repeat(21)}${n}`;
export const playlistId = (n: number) => `${'p'.repeat(21)}${n}`;
export const trackUrl = (n: number) => `https://open.spotify.com/track/${trackId(n)}`;
export const coverUrl = (n: number) => `https://i.scdn.co/image/${'c'.repeat(39)}${n}`;

/** Copia sin las claves indicadas. */
export function without<T extends object, K extends keyof T>(value: T, ...keys: K[]): Omit<T, K> {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

export const NOW = new Date('2026-12-20T15:00:00.000Z');

export const legacyTrack = {
  pk: 'TRACK',
  date: '2027-01-01',
  title: 'Fixture Song One',
  artist: 'Fixture Artist One',
  album: 'Fixture Album One',
  releaseYear: 1991,
  spotifyTrackId: trackId(1),
  spotifyUrl: trackUrl(1),
  coverUrl: coverUrl(1),
  spotifyArtistId: artistId(1),
  selectionCriterion: 'editorial',
  createdAt: '2026-12-01T10:00:00.000Z',
  description: 'Fixture description one',
  workId: 'wrk_fixture000001',
  recordingId: 'rec_fixture000001',
};

export const cleanTrack = {
  pk: 'TRACK',
  date: '2027-01-02',
  title: 'Fixture Song Two',
  artist: 'Fixture Artist Two',
  album: 'Fixture Album Two',
  releaseYear: 1994,
  selectionCriterion: 'editorial',
  createdAt: '2026-12-01T10:00:00.000Z',
  description: 'Fixture description two',
  workId: 'wrk_fixture000002',
  recordingId: 'rec_fixture000002',
};

export const legacyExtra = {
  pk: 'EXTRA',
  date: '2027-01-03#ext_fixture00001',
  version: 1,
  id: 'ext_fixture00001',
  editionDate: '2027-01-03',
  publishAt: '2027-01-03T18:00:00.000Z',
  title: 'Fixture Extra Song',
  artist: 'Fixture Extra Artist',
  album: 'Fixture Extra Album',
  releaseYear: 2001,
  spotifyTrackId: trackId(5),
  spotifyUrl: trackUrl(5),
  description: 'Fixture extra description',
  descriptionEn: 'Fixture extra description in English',
  request: { reason: 'Fixture extra reason', actor: 'mati', requestId: 'req_fixture_extra' },
};

export const legacyLink = {
  pk: 'LINK',
  date: 'spotify#rec_fixture000001',
  version: 3,
  data: {
    trackId: trackId(1),
    url: trackUrl(1),
    linkedAt: '2026-12-01T10:00:00.000Z',
    availability: {
      trackId: trackId(1),
      status: 'ok',
      negatives: 0,
      attempts: 0,
      checkedAt: '2026-12-02T10:00:00.000Z',
    },
  },
};

export const legacyLinkWithoutAvailability = {
  pk: 'LINK',
  date: 'spotify#rec_fixture000002',
  version: 1,
  data: { trackId: trackId(2), url: trackUrl(2), linkedAt: '2026-12-03T10:00:00.000Z' },
};

export const ownLink = {
  pk: 'LINK',
  date: 'spotify#rec_fixture000003',
  version: 2,
  data: {
    identification: 'accepted',
    tolerate: ['version-mismatch'],
    linkedAt: '2026-12-04T10:00:00.000Z',
  },
};

const publishedTrack = without(legacyTrack, 'pk');

export const publishedEvent = {
  pk: 'EVENT#2026',
  date: '2026-12-05T10:00:00.000Z#evt_fixture0001',
  version: 1,
  data: {
    id: 'evt_fixture0001',
    at: '2026-12-05T10:00:00.000Z',
    actor: 'system',
    action: 'published',
    requestId: 'req_fixture_pub',
    date: '2027-01-01',
    before: { ...legacyTrack, title: 'Fixture Previous Song' },
    after: publishedTrack,
    rulesVersion: 'policy-1.2',
  },
};

export const linkedEvent = {
  pk: 'EVENT#2026',
  date: '2026-12-06T10:00:00.000Z#evt_fixture0002',
  version: 1,
  data: {
    id: 'evt_fixture0002',
    at: '2026-12-06T10:00:00.000Z',
    actor: 'mati',
    action: 'linked',
    requestId: 'req_fixture_link',
    workId: 'wrk_fixture000001',
    before: trackId(3),
    after: trackId(4),
    rulesVersion: 'policy-1.2',
  },
};

export const ownEvent = {
  pk: 'EVENT#2026',
  date: '2026-12-07T10:00:00.000Z#evt_fixture0003',
  version: 1,
  data: {
    id: 'evt_fixture0003',
    at: '2026-12-07T10:00:00.000Z',
    actor: 'system',
    action: 'availability-checked',
    requestId: 'avail_fixture',
    before: { status: 'unknown', negatives: 0 },
    after: { status: 'ok', negatives: 0 },
    rulesVersion: 'policy-1.2',
  },
};

export const linkRequest = {
  pk: 'REQ',
  date: 'req_fixture_link',
  version: 1,
  data: {
    fingerprint: 'f'.repeat(64),
    at: '2026-12-06T10:00:00.000Z',
    result: {
      data: {
        trackId: trackId(4),
        url: trackUrl(4),
        linkedAt: '2026-12-06T10:00:00.000Z',
      },
      publication: [{ date: '2027-01-01', published: true, pending: [] }],
      warnings: [],
    },
  },
};

export const ownPlaylist = {
  pk: 'PLAYLIST',
  date: '2027',
  playlistId: playlistId(1),
  url: `https://open.spotify.com/playlist/${playlistId(1)}`,
  createdAt: '2026-12-10T10:00:00.000Z',
};

export const playlistEntry = {
  pk: 'PLAYLIST#2027',
  date: '2027-01-01',
  spotifyTrackId: trackId(1),
  syncedAt: '2027-01-02T12:30:00.000Z',
  origin: 'added',
  leftovers: [{ spotifyTrackId: trackId(6), origin: 'added' }],
};

export const idClaim = { pk: 'CLAIM', date: `id#${trackId(1)}`, trackDate: '2027-01-01' };
export const recordingClaim = {
  pk: 'CLAIM',
  date: `rec#${'d'.repeat(64)}`,
  trackDate: '2027-01-01',
};
export const artistIdKey = {
  pk: 'ARTIST',
  date: `id#${artistId(1)}`,
  dates: ['2027-01-01'],
  version: 1,
};
export const artistNameKey = {
  pk: 'ARTIST',
  date: 'name#fixture artist one',
  dates: ['2027-01-01'],
  version: 1,
};

export const distribution = {
  pk: 'DIST',
  date: '2027-01-01#instagram',
  status: 'published',
  permalink: 'https://daywave.example/en/tracks/2027-01-01',
};

export const shadowRun = {
  pk: 'SHADOW#RUN',
  date: 'run_fixture',
  metrics: { selection: { popularity: { withRank: 3, topHit: { count: 1, share: 0.3 } } } },
  spotifyLeaks: [],
};

/** Una entrada con un enlace de Spotify pegado en el texto: no hay transformación conocida. */
export const entryWithUrl = {
  pk: 'ENTRY',
  date: 'ent_fixture00001',
  version: 2,
  data: { rationale: `Fixture rationale ${trackUrl(9)}`, state: 'candidate' },
};

export const legacyItems = [
  legacyTrack,
  cleanTrack,
  legacyExtra,
  legacyLink,
  legacyLinkWithoutAvailability,
  ownLink,
  publishedEvent,
  linkedEvent,
  ownEvent,
  linkRequest,
  ownPlaylist,
  playlistEntry,
  idClaim,
  recordingClaim,
  artistIdKey,
  artistNameKey,
  distribution,
  shadowRun,
];

/** Textos de atributos (no claves) de los ítems: ninguno puede aparecer en la salida. */
export function attributeValues(items: readonly object[]): string[] {
  const keys = new Set(items.flatMap((item) => [(item as Item).pk, (item as Item).date]));
  const values = new Set<string>();
  const walk = (value: unknown, top: boolean) => {
    if (typeof value === 'string') {
      if (!keys.has(value) && value.length >= 8) values.add(value);
    } else if (Array.isArray(value)) value.forEach((inner) => walk(inner, false));
    else if (value && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        if (!(top && (key === 'pk' || key === 'date'))) walk(inner, false);
      }
    }
  };
  for (const item of items) walk(item, true);
  // Las IDs de las claves `id#…` también son datos de Spotify.
  for (const key of keys) if (key.startsWith('id#')) values.add(key.slice(3));
  return [...values];
}

type Item = { pk: string; date: string };

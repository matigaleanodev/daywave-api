import { coreTitle, normalizeArtist, normalizeText } from '../shared/text.ts';
import type { SpotifyTrack } from './index.ts';

export { coreTitle, normalizeArtist, normalizeText };

/** Propuesta editorial que hay que resolver contra el catálogo real de Spotify. */
export interface MatchProposal {
  title: string;
  artist: string;
  releaseYear: number;
}

export type MatchRejection =
  | 'no-results'
  | 'artist-mismatch'
  | 'title-mismatch'
  | 'wrong-version'
  | 'ambiguous'
  | 'year-mismatch';

export type MatchResult =
  { status: 'matched'; track: SpotifyTrack } | { status: 'rejected'; reason: MatchRejection };

/** Diferencia de años tolerada entre lo que afirma el modelo y lo que informa Spotify. */
const YEAR_TOLERANCE = 1;

const LIVE_ALBUM = /\b(?:live|en vivo|ao vivo)\b/;

/**
 * Decide si alguno de los resultados de Spotify es, sin dudas, la canción propuesta.
 * Las dudas se rechazan: es preferible pedir otra propuesta que guardar una coincidencia
 * incorrecta. Nada de esto envía datos de Spotify a ningún modelo; es comparación local.
 */
export function matchProposal(
  results: readonly SpotifyTrack[],
  proposal: MatchProposal,
): MatchResult {
  const reject = (reason: MatchRejection): MatchResult => ({ status: 'rejected', reason });
  if (results.length === 0) return reject('no-results');

  const wantedTitle = coreTitle(proposal.title);
  const wantedArtist = normalizeArtist(proposal.artist);
  const wantsLive = LIVE_ALBUM.test(normalizeText(proposal.title));

  const sameArtist = results.filter((track) => normalizeArtist(track.artist) === wantedArtist);
  if (sameArtist.length === 0) return reject('artist-mismatch');

  const sameTitle = sameArtist.filter((track) => coreTitle(track.title) === wantedTitle);
  if (sameTitle.length === 0) {
    const extended = sameArtist.some((track) =>
      coreTitle(track.title).startsWith(`${wantedTitle} `),
    );
    return reject(extended ? 'wrong-version' : 'title-mismatch');
  }

  // Un álbum en vivo trae el mismo título de canción: se descarta salvo que se haya pedido.
  const studio = sameTitle.filter(
    (track) => wantsLive || !LIVE_ALBUM.test(normalizeText(track.album)),
  );
  if (studio.length === 0) return reject('wrong-version');

  if (new Set(studio.map((track) => track.artistId)).size > 1) return reject('ambiguous');

  const nearYear = studio.filter(
    (track) => Math.abs(track.releaseYear - proposal.releaseYear) <= YEAR_TOLERANCE,
  );
  if (nearYear.length === 0) return reject('year-mismatch');

  const candidates = nearYear;

  // Misma grabación en varios lanzamientos: año exacto, luego álbum/single, luego el más antiguo.
  const rank = (track: SpotifyTrack) => [
    track.releaseYear === proposal.releaseYear ? 0 : 1,
    track.albumType === 'compilation' ? 1 : 0,
    track.releaseDate,
  ];
  const [best] = [...candidates].sort((a, b) => {
    const [ay, ac, ad] = rank(a) as [number, number, string];
    const [by, bc, bd] = rank(b) as [number, number, string];
    return ay - by || ac - bc || ad.localeCompare(bd);
  });
  return best ? { status: 'matched', track: best } : reject('no-results');
}

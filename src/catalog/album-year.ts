import { versionKindOfNote, versionKindOfTitle } from '../shared/text.ts';
import type { RecordingType, ReviewCase } from './types.ts';

export interface ReleaseCandidate {
  releaseGroupId: string;
  title: string;
  primaryType?: string;
  secondaryTypes: string[];
  /** `YYYY`, `YYYY-MM` o `YYYY-MM-DD`. */
  date?: string;
  official: boolean;
  /** false: el lanzamiento está acreditado a otro (p. ej. "Various Artists"). */
  ownArtist: boolean;
}

export interface RecordingCandidate {
  mbid: string;
  title: string;
  disambiguation: string;
  durationMs?: number;
  releases: ReleaseCandidate[];
}

export function recordingTypeOf(
  candidate: Pick<RecordingCandidate, 'title' | 'disambiguation'>,
): RecordingType {
  const kind = versionKindOfNote(candidate.disambiguation) ?? versionKindOfTitle(candidate.title);
  if (kind === undefined) return 'studio';
  return kind === 'live' || kind === 'remix' ? kind : 'other';
}

interface Group {
  id: string;
  title: string;
  primaryType: string;
  secondaryTypes: string[];
  date?: string;
}

export interface AlbumYear {
  album?: string;
  year?: number;
  releaseGroupId?: string;
  cases: ReviewCase[];
}

const EXCLUDED_SECONDARY: Record<string, RecordingType | 'never'> = {
  Compilation: 'never',
  'DJ-mix': 'never',
  Demo: 'never',
  Interview: 'never',
  Spokenword: 'never',
  'Mixtape/Street': 'never',
  Live: 'live',
  Remix: 'remix',
};
const SINGLE_TO_ALBUM_MONTHS = 24;

/** Una fecha incompleta se ordena al final de su año o mes: no se le supone ser la primera. */
const sortKey = (date: string) => `${date}${'-99-99'.slice(date.length - 4)}`;
const yearOf = (date: string) => Number(date.slice(0, 4));
const monthIndex = (date: string) => yearOf(date) * 12 + Number(date.slice(5, 7) || 1) - 1;
const byDate = (a: Group, b: Group) =>
  sortKey(a.date as string).localeCompare(sortKey(b.date as string)) || a.id.localeCompare(b.id);

/**
 * Regla de álbum y año originales (política 1.2, datos musicales). Recibe las grabaciones de la
 * obra del mismo artista y el tipo de la versión elegida. Lo que no queda claro va a revisión:
 * nunca se completa por suposición.
 */
export function originalAlbumAndYear(
  recordings: readonly RecordingCandidate[],
  chosenType: RecordingType = 'studio',
): AlbumYear {
  const groups = new Map<string, Group>();
  for (const recording of recordings) {
    const type = recordingTypeOf(recording);
    // Si la versión elegida no es de estudio, valen solo los lanzamientos de su tipo.
    if (type !== chosenType) continue;
    for (const release of recording.releases) {
      if (!release.official || !release.ownArtist) continue;
      const current = groups.get(release.releaseGroupId);
      const date =
        release.date && (!current?.date || sortKey(release.date) < sortKey(current.date))
          ? release.date
          : current?.date;
      groups.set(release.releaseGroupId, {
        id: release.releaseGroupId,
        title: release.title,
        primaryType: release.primaryType ?? 'Other',
        secondaryTypes: release.secondaryTypes,
        ...(date && { date }),
      });
    }
  }

  let eligible = [...groups.values()].filter(
    (group) =>
      ['Album', 'Single', 'EP'].includes(group.primaryType) &&
      group.secondaryTypes.every((secondary) => {
        const rule = EXCLUDED_SECONDARY[secondary];
        return rule === undefined || rule === chosenType;
      }),
  );
  const soundtrack = (group: Group) => group.secondaryTypes.includes('Soundtrack');
  eligible = eligible.filter(
    (group) =>
      !soundtrack(group) ||
      !eligible.some(
        (other) =>
          !soundtrack(other) &&
          other.date !== undefined &&
          (group.date === undefined || yearOf(other.date) <= yearOf(group.date)),
      ),
  );

  const dated = eligible.filter((group) => group.date !== undefined).sort(byDate);
  const first = dated[0];
  if (!first) {
    return {
      cases: [
        {
          field: 'album',
          category: 'identification',
          kind: 'missing',
          message:
            eligible.length === 0
              ? 'Ningún lanzamiento oficial válido en MusicBrainz'
              : 'Los lanzamientos válidos no tienen fecha',
        },
      ],
    };
  }

  const year = yearOf(first.date as string);
  const albums = dated.filter((group) => group.primaryType === 'Album');
  const album = albums[0];
  const fromSingle = first.primaryType !== 'Album';
  const withinWindow =
    album !== undefined &&
    (!fromSingle ||
      monthIndex(album.date as string) - monthIndex(first.date as string) <=
        SINGLE_TO_ALBUM_MONTHS);
  const chosen = withinWindow ? (album as Group) : first;

  const rivals = dated.filter(
    (group) =>
      group.id !== chosen.id &&
      group.primaryType === chosen.primaryType &&
      group.title !== chosen.title &&
      // Empate exacto, o una fecha incompleta que podría ser anterior a la elegida.
      (group.date === chosen.date ||
        (chosen.date as string).startsWith(group.date as string) ||
        (group.date as string).startsWith(chosen.date as string)),
  );
  if (rivals.length > 0) {
    return {
      year,
      cases: [
        {
          field: 'album',
          category: 'discrepancy',
          kind: 'ambiguous',
          message: 'Varios lanzamientos posibles como álbum original',
          values: [chosen, ...rivals].map((group) => `${group.title} (${group.date})`),
        },
      ],
    };
  }
  return { album: chosen.title, year, releaseGroupId: chosen.id, cases: [] };
}

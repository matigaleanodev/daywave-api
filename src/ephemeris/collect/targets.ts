import type { CatalogRepository } from '../../catalog/repository.ts';
import { preferredRecording } from '../../catalog/types.ts';
import { ephemerisId, identityOf } from '../model.ts';

/** Entidad del catálogo que se consulta en las fuentes. La clave ordena y sirve de cursor. */
export type Target =
  | {
      key: string;
      type: 'artist';
      artistId: string;
      mbid: string;
      name: string;
      /** Obras del catálogo de las que es artista principal. */
      workIds: string[];
    }
  | {
      key: string;
      type: 'work';
      workId: string;
      title: string;
      artistIds: string[];
      recordingMbid?: string;
      workMbid?: string;
    }
  | {
      key: string;
      type: 'album';
      releaseGroupMbid: string;
      album?: string;
      artistIds: string[];
      workIds: string[];
    };

export type TargetType = Target['type'];

/**
 * Objetivos de la recopilación: artista principal, obra y álbum de cada obra vigente del catálogo.
 * Solo por identificador de MusicBrainz: lo que no lo tiene no se busca por nombre.
 */
export async function buildTargets(
  catalog: Pick<CatalogRepository, 'listWorks' | 'getArtist'>,
): Promise<Target[]> {
  const targets = new Map<string, Target>();
  const artists = new Map<string, Promise<Target | undefined>>();
  for (const work of await catalog.listWorks()) {
    if (work.mergedInto) continue;
    const recording = preferredRecording(work);
    const principal = work.artistIds[0];
    if (principal) {
      if (!artists.has(principal)) {
        artists.set(
          principal,
          catalog.getArtist(principal).then((artist) =>
            artist?.mbid
              ? {
                  key: `art#${artist.id}`,
                  type: 'artist' as const,
                  artistId: artist.id,
                  mbid: artist.mbid.value,
                  name: artist.name.value,
                  workIds: [],
                }
              : undefined,
          ),
        );
      }
      const target = await artists.get(principal);
      if (target?.type === 'artist') {
        targets.set(target.key, target);
        target.workIds.push(work.id);
      }
    }
    const recordingMbid = recording?.mbid?.value;
    const workMbid = work.mbWorkId?.value;
    if (recordingMbid || workMbid) {
      targets.set(`wrk#${work.id}`, {
        key: `wrk#${work.id}`,
        type: 'work',
        workId: work.id,
        title: work.title.value,
        artistIds: [...work.artistIds],
        ...(recordingMbid && { recordingMbid }),
        ...(workMbid && { workMbid }),
      });
    }
    const releaseGroupMbid = recording?.observed?.releaseGroupMbid;
    if (releaseGroupMbid) {
      const key = `rg#${releaseGroupMbid}`;
      const existing = targets.get(key);
      if (existing?.type === 'album') {
        existing.workIds.push(work.id);
        for (const id of work.artistIds) {
          if (!existing.artistIds.includes(id)) existing.artistIds.push(id);
        }
      } else {
        const album = recording.album?.value ?? recording.observed?.album;
        targets.set(key, {
          key,
          type: 'album',
          releaseGroupMbid,
          ...(album && { album }),
          artistIds: [...work.artistIds],
          workIds: [work.id],
        });
      }
    }
  }
  // Por unidades de código, igual que compara el cursor (`key > cursor`): los ids base64url
  // mezclan mayúsculas, minúsculas, `-` y `_`, y `localeCompare` los ordena distinto.
  return [...targets.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** Identificadores de las efemérides que puede producir un objetivo. */
export function ephemerisIdsOf(target: Target): string[] {
  const id = (subject: Parameters<typeof identityOf>[0]) => ephemerisId(identityOf(subject));
  switch (target.type) {
    case 'artist':
      return [
        id({ kind: 'birth', artistId: target.artistId }),
        id({ kind: 'death', artistId: target.artistId }),
      ];
    case 'work':
      return [id({ kind: 'work-anniversary', workId: target.workId })];
    case 'album':
      return [id({ kind: 'album-anniversary', releaseGroupMbid: target.releaseGroupMbid })];
  }
}

/** Identificadores externos usados: si cambian (corrección de identidad), se vuelve a consultar. */
export function fingerprintOf(target: Target): string {
  switch (target.type) {
    case 'artist':
      return target.mbid;
    case 'work':
      return `${target.recordingMbid ?? ''}|${target.workMbid ?? ''}`;
    case 'album':
      return target.releaseGroupMbid;
  }
}

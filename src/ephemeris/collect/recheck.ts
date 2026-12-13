/**
 * Reverificación de una efeméride automática contra MusicBrainz y Wikidata. La usa el paso de
 * reverificación del tick (hilo 3) y la reverificación acotada de la API administrativa; aplicar
 * el resultado al registro (`applyCheck` / `recordCheck`) es del dominio.
 */
import type { CatalogRepository } from '../../catalog/repository.ts';
import { preferredRecording } from '../../catalog/types.ts';
import type { CheckResult, Ephemeris, EphemerisSource } from '../model.ts';
import { probeTargets, type CollectorSources } from './probe.ts';
import type { Target } from './targets.ts';

export interface RecheckDeps {
  catalog: Pick<CatalogRepository, 'getArtist' | 'getWork'>;
  sources: CollectorSources;
}

/**
 * `confirmed`: las dos fuentes coinciden con el valor registrado. `contradicted`: acuerdan otro
 * valor (`value-changed`) o ya no coinciden entre sí (`sources-disagree`). `unavailable`: falló un
 * proveedor; no cambia nada. `insufficient`: falta respaldo o el registro no es reconsultable.
 */
export interface Recheck {
  outcome: CheckResult['outcome'];
  detail?: string;
  /** Fuentes de esta consulta, para sumarlas a la procedencia del registro. */
  sources?: EphemerisSource[];
}

/** Objetivo vigente según el catálogo: si la identidad externa se corrigió, se usa la nueva. */
async function targetOf(eph: Ephemeris, catalog: RecheckDeps['catalog']) {
  const { entities } = eph;
  switch (eph.kind) {
    case 'birth':
    case 'death': {
      const artistId = entities.artistIds[0];
      const artist = artistId ? await catalog.getArtist(artistId) : null;
      if (!artist?.mbid) return undefined;
      return {
        key: `art#${artist.id}`,
        type: 'artist',
        artistId: artist.id,
        mbid: artist.mbid.value,
        name: artist.name.value,
        workIds: [...entities.workIds],
      } satisfies Target;
    }
    case 'work-anniversary': {
      // Tras una fusión el registro conserva ambas obras: se usa la primera vigente.
      let work: Awaited<ReturnType<typeof catalog.getWork>> = null;
      for (const workId of entities.workIds) {
        const candidate = await catalog.getWork(workId);
        if (candidate && !candidate.mergedInto) {
          work = candidate;
          break;
        }
      }
      if (!work) return undefined;
      const recordingMbid = preferredRecording(work)?.mbid?.value;
      const workMbid = work.mbWorkId?.value;
      if (!recordingMbid && !workMbid) return undefined;
      return {
        key: `wrk#${work.id}`,
        type: 'work',
        workId: work.id,
        title: work.title.value,
        artistIds: [...work.artistIds],
        ...(recordingMbid && { recordingMbid }),
        ...(workMbid && { workMbid }),
      } satisfies Target;
    }
    case 'album-anniversary':
      if (!entities.releaseGroupMbid) return undefined;
      return {
        key: `rg#${entities.releaseGroupMbid}`,
        type: 'album',
        releaseGroupMbid: entities.releaseGroupMbid,
        artistIds: [...entities.artistIds],
        workIds: [...entities.workIds],
      } satisfies Target;
    default:
      return undefined;
  }
}

const COLLECTABLE = new Set(['birth', 'death', 'work-anniversary', 'album-anniversary']);

export async function recheckEphemeris(eph: Ephemeris, deps: RecheckDeps): Promise<Recheck> {
  if (!COLLECTABLE.has(eph.kind)) return { outcome: 'insufficient', detail: 'not-collectable' };
  const target = await targetOf(eph, deps.catalog);
  if (!target) return { outcome: 'insufficient', detail: 'entity-missing' };

  const outcome = (await probeTargets([target], deps.sources)).get(target.key);
  if (outcome?.status !== 'ok') {
    return { outcome: 'unavailable', detail: outcome?.detail ?? 'no-outcome' };
  }
  const observation = outcome.observations.find((o) => o.kind === eph.kind);
  if (!observation) return { outcome: 'insufficient', detail: 'missing-source' };
  const { sources, assessment, value } = observation;
  if (assessment.reasons.includes('sources-disagree')) {
    return { outcome: 'contradicted', detail: 'sources-disagree', sources };
  }
  const same =
    value.precision === eph.precision &&
    value.year === eph.year &&
    value.month === eph.month &&
    value.day === eph.day;
  if (assessment.outcome === 'agree' && !same) {
    return { outcome: 'contradicted', detail: 'value-changed', sources };
  }
  if (assessment.outcome !== 'agree') {
    return {
      outcome: 'insufficient',
      detail: assessment.reasons.filter((r) => r !== 'mourning').join(',') || 'insufficient',
      sources,
    };
  }
  return { outcome: 'confirmed', sources };
}

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { withTableProbe } from '../diagnostics/table-probe.ts';
import { SpotifyAuthError } from '../spotify/errors.ts';
import { AmbiguousSpotifyWriteError } from '../spotify/playlist-client.ts';
import {
  syncPlaylists,
  type DriftEntry,
  type SyncDependencies,
  type YearSyncReport,
} from '../playlist/sync.ts';
import { createPlaylistDependencies } from './playlist-dependencies.ts';

/**
 * Salida y log del job: conteos, claves de edición (fecha o `fecha#id`) y veredictos propios.
 * Nunca IDs, URI ni URL de pistas de Spotify, ni títulos.
 */
export interface PlaylistJobOutput {
  lastEligible: string;
  years: {
    year: number;
    added: number;
    adopted: number;
    shared: number;
    unresolved: YearSyncReport['unresolved'];
    deferred: number;
    appendedOutOfOrder: string[];
    /** Ediciones registradas que ya no se encuentran en la playlist: revisión manual. */
    drift: DriftEntry[];
    interrupted?: YearSyncReport['interrupted'];
  }[];
  skippedIncomplete: string[];
  skippedUnlinked: string[];
  skippedLocked: number[];
}

/**
 * Sincronización de la playlist histórica. Es independiente de la preparación del catálogo: solo
 * agrega ediciones de días ya terminados en todas las zonas (desde las 12:00 UTC de D+1), las
 * resuelve en el momento sin guardar nada de Spotify y es idempotente. Nunca quita canciones: una
 * edición registrada que ya no está se informa como deriva para revisión manual.
 */
export interface PlaylistInvocationContext {
  getRemainingTimeInMillis(): number;
}

export function createSyncPlaylistHandler(
  source: SyncDependencies | (() => Promise<SyncDependencies>),
) {
  let resolved: Promise<SyncDependencies> | undefined;
  const dependencies = () =>
    typeof source === 'function' ? (resolved ??= source()) : Promise.resolve(source);

  return async (
    _event?: unknown,
    context?: PlaylistInvocationContext,
  ): Promise<PlaylistJobOutput> => {
    const deps = await dependencies();
    // Con contexto de Lambda, el presupuesto de escritura también respeta el tiempo restante.
    const deadlineMs = context
      ? deps.now().getTime() + context.getRemainingTimeInMillis()
      : undefined;
    let report;
    try {
      report = await syncPlaylists(deps, deadlineMs === undefined ? {} : { deadlineMs });
    } catch (error) {
      if (error instanceof AmbiguousSpotifyWriteError) {
        // Sin títulos ni cuerpos: el candado queda vigente hasta que venza.
        console.error(
          JSON.stringify({ event: 'playlist-sync-ambiguous-write', message: error.message }),
        );
      }
      if (error instanceof SpotifyAuthError && error.failure === 'rotation_not_persisted') {
        // Sin el token: el mensaje del error ya no lo incluye.
        console.error(
          JSON.stringify({ event: 'playlist-sync-rotation-not-persisted', message: error.message }),
        );
      }
      throw error;
    }
    const output: PlaylistJobOutput = {
      lastEligible: report.lastEligible,
      years: report.years.map((year) => ({
        year: year.year,
        added: year.added.length,
        adopted: year.adopted.length,
        shared: year.shared.length,
        unresolved: year.unresolved,
        deferred: year.deferred.length,
        appendedOutOfOrder: year.appendedOutOfOrder,
        drift: year.drift,
        ...(year.interrupted && { interrupted: year.interrupted }),
      })),
      skippedIncomplete: report.skippedIncomplete,
      skippedUnlinked: report.skippedUnlinked,
      skippedLocked: report.skippedLocked,
    };
    console.info(JSON.stringify({ event: 'playlist-sync', ...output }));
    return output;
  };
}

export const handler = withTableProbe(
  createSyncPlaylistHandler(() => createPlaylistDependencies(process.env)),
  process.env,
  () => new DynamoDBClient({}),
);

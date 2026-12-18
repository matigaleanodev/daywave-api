import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { withTableProbe } from '../diagnostics/table-probe.ts';
import { SpotifyAuthError } from '../spotify/errors.ts';
import { AmbiguousSpotifyWriteError } from '../spotify/playlist-client.ts';
import { syncPlaylists, type KeptPrevious, type SyncDependencies } from '../playlist/sync.ts';
import { createPlaylistDependencies } from './dependencies.ts';

export interface PlaylistJobOutput {
  lastEligible: string;
  years: {
    year: number;
    added: number;
    adopted: number;
    relinked: number;
    /** Fecha, motivo y, si es de una extraordinaria, su `extraId` (sin IDs de Spotify ni títulos). */
    keptPrevious: KeptPrevious[];
  }[];
  skippedIncomplete: string[];
  skippedLocked: number[];
}

/**
 * Sincronización de la playlist histórica. Es independiente de la preparación del catálogo: solo
 * agrega canciones de días ya terminados en todas las zonas (desde las 12:00 UTC de D+1) y es
 * idempotente. Si el enlace de una fecha ya sincronizada cambió, agrega el nuevo y quita el ID
 * anterior solo cuando el estado prueba que lo agregó Daywave. El log lleva conteos, nunca títulos.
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
      // keptPrevious lleva fecha, motivo y extraId si corresponde (sin IDs de Spotify ni títulos):
      // son IDs viejos que quedan para revisión manual porque no se puede probar que los haya
      // agregado Daywave.
      years: report.years.map(({ year, added, adopted, relinked, keptPrevious }) => ({
        year,
        added: added.length,
        adopted: adopted.length,
        relinked: relinked.length,
        keptPrevious,
      })),
      skippedIncomplete: report.skippedIncomplete,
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

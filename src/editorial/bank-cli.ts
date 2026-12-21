/** Órdenes `bank` y `availability` de la CLI editorial. Solo traducen argumentos. */
import type { CatalogRepository } from '../catalog/repository.ts';
import {
  availabilityVerdictOf,
  createAvailabilityService,
  dueReason,
  ownAvailability,
  readSpotifyBlock,
} from './availability.ts';
import { createBankService } from './bank.ts';
import type { Command } from './service.ts';
import type { EditorialStore } from './store.ts';

export const BANK_CLI_USAGE = `  bank [show] | bank set <entrada,entrada,...> | bank refresh
      (banco de siete reservas aprobadas; set es de Mati y fija el orden)
  availability   (fechas próximas: veredicto propio y próxima comprobación; no llama a Spotify)`;

interface Backend {
  store: EditorialStore;
  catalog: CatalogRepository;
  now?: () => Date;
}

export function runBankCommand(
  backend: Backend,
  [action = 'show', list]: (string | undefined)[],
  command: Command,
) {
  const bank = createBankService(backend);
  if (action === 'show') return bank.bank();
  if (action === 'refresh') return bank.refresh({ actor: 'system', ...command });
  if (action === 'set') {
    if (list === undefined) throw new Error('Falta la lista de entradas (separadas por coma)');
    return bank.setBank(list.split(',').filter(Boolean), command);
  }
  throw new Error(`Acción de banco desconocida: ${action}`);
}

/** Solo lectura: el resolvedor falla si alguien lo llama, así esta orden nunca toca Spotify. */
export async function availabilityReport({ store, catalog, now = () => new Date() }: Backend) {
  const service = createAvailabilityService({
    store,
    catalog,
    now,
    resolver: {
      resolve: () => Promise.reject(new Error('La CLI no comprueba disponibilidad en Spotify')),
    },
  });
  const at = now().getTime();
  const block = await readSpotifyBlock(store);
  return {
    spotifyBlockedUntil: block && block.getTime() > at ? block.toISOString() : null,
    dates: (await service.monitored()).map((m) => {
      const own = ownAvailability(m.link, m.recordingId);
      return {
        date: m.date,
        entryId: m.entryId,
        recordingId: m.recordingId,
        linked: m.link !== undefined,
        status: availabilityVerdictOf(m.link, m.recordingId),
        ...(own && {
          checkedAt: own.checkedAt ?? null,
          attempts: own.attempts,
          negatives: own.negatives,
          ...(own.lastReason && { lastReason: own.lastReason }),
        }),
        due: m.link ? (dueReason(m.date, m.link, at, m.recordingId) ?? null) : null,
      };
    }),
  };
}

/** Órdenes `bank` y `availability` de la CLI editorial. Solo traducen argumentos. */
import type { CatalogRepository } from '../catalog/repository.ts';
import {
  availabilityOf,
  createAvailabilityService,
  dueReason,
  readSpotifyBlock,
} from './availability.ts';
import { createBankService } from './bank.ts';
import type { Command } from './service.ts';
import type { EditorialStore } from './store.ts';

export const BANK_CLI_USAGE = `  bank [show] | bank set <entrada,entrada,...> | bank refresh
      (banco de siete reservas aprobadas; set es de Mati y fija el orden)
  availability   (fechas próximas: estado del enlace y próxima comprobación; no llama a Spotify)`;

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

/** Solo lectura: la sonda falla si alguien la llama, así esta orden nunca toca Spotify. */
export async function availabilityReport({ store, now = () => new Date() }: Backend) {
  const service = createAvailabilityService({
    store,
    now,
    probe: {
      check: () => Promise.reject(new Error('La CLI no comprueba disponibilidad en Spotify')),
    },
  });
  const at = now().getTime();
  const block = await readSpotifyBlock(store);
  return {
    spotifyBlockedUntil: block && block.getTime() > at ? block.toISOString() : null,
    dates: (await service.monitored()).map((m) => ({
      date: m.date,
      entryId: m.entryId,
      recordingId: m.recordingId,
      linked: m.link !== undefined,
      status: availabilityOf(m.link),
      ...(m.link?.availability && {
        checkedAt: m.link.availability.checkedAt ?? null,
        attempts: m.link.availability.attempts,
        negatives: m.link.availability.negatives,
      }),
      due: m.link ? (dueReason(m.date, m.link, at) ?? null) : null,
    })),
  };
}

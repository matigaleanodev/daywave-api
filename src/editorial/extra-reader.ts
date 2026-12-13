/** Lectura de extraordinarias. La visibilidad la aplica quien lee (API pública, playlist). */
import type { IsoDate } from '../shared/dates.ts';
import {
  compareExtras,
  EXTRA_ID_PATTERN,
  EXTRA_PARTITION,
  extraKey,
  type ExtraEdition,
} from './extra.ts';
import type { EditorialStore } from './store.ts';

export interface ExtraReader {
  /** Todas, también futuras, en orden editorial. `range` acota por fecha editorial inclusiva. */
  listExtras(range?: { from: IsoDate; to: IsoDate }): Promise<ExtraEdition[]>;
  getExtra(date: IsoDate, id: string): Promise<ExtraEdition | null>;
}

export function createExtraReader(store: Pick<EditorialStore, 'get' | 'list'>): ExtraReader {
  return {
    async listExtras(range) {
      // `#` ordena antes que cualquier carácter del id y `~` después: el rango cubre el día entero.
      const items = await store.list(
        EXTRA_PARTITION,
        range && { from: `${range.from}#`, to: `${range.to}#~` },
      );
      return (items as unknown as ExtraEdition[]).sort(compareExtras);
    },
    async getExtra(date, id) {
      if (!EXTRA_ID_PATTERN.test(id)) return null;
      return (await store.get(EXTRA_PARTITION, extraKey(date, id))) as ExtraEdition | null;
    },
  };
}

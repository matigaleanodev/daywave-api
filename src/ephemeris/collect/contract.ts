/**
 * Lo que la recopilación entrega al dominio (contrato EPH v1 del hilo 1). `Observation` y el
 * puerto de ingreso se reemplazan por los de `../service.ts` cuando esté en la rama.
 */
import type { DateValue, EphemerisKind, EphemerisSource, Recurrence } from '../model.ts';

export type { EphemerisKind, EphemerisSource } from '../model.ts';

export interface Observation {
  kind: EphemerisKind;
  subject: { artistId?: string; workId?: string; releaseGroupMbid?: string; wikidata?: string };
  label: string;
  value: DateValue;
  recurrence: Recurrence;
  entities: {
    artistIds: string[];
    workIds: string[];
    musicbrainz: string[];
    wikidata: string[];
    releaseGroupMbid?: string;
  };
  sources: EphemerisSource[];
  assessment: { outcome: 'agree' | 'disagree' | 'insufficient'; reasons: string[] };
}

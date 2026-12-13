/**
 * Casos de uso de efemérides para la API protegida (sesión 08): adapta el puerto HTTP a los
 * servicios del dominio (registro y decisiones), del recopilador (estado y reverificación) y del
 * servicio editorial (reservas). No agrega reglas: solo traduce formas.
 */
import type { CatalogRepository } from '../catalog/repository.ts';
import type { EphemerisRecheck } from '../editorial/ephemeris-steps.ts';
import { EditorialError, type Command, type EditorialService } from '../editorial/service.ts';
import type { EditorialStore } from '../editorial/store.ts';
import { readCollectionStatus } from '../ephemeris/collect/collector.ts';
import type { DateValue, Ephemeris, EphemerisSource } from '../ephemeris/model.ts';
import {
  createEphemerisService,
  type EphemerisOutcome,
  type EphemerisPatch as DomainPatch,
} from '../ephemeris/service.ts';
import type {
  AdminEphemerides,
  EphemerisPatch,
  ManualEphemerisInput,
  ManualSource,
} from './events-routes.ts';

/** Plazo de la reverificación acotada: la API HTTP corta la integración a los 30 s. */
export const API_RECHECK_MS = 10_000;

/** El dominio devuelve marcas internas; la API conserva su forma y avisa la pérdida de validez. */
function adminOutcome({
  lostValidity,
  noop: _noop,
  ...outcome
}: EphemerisOutcome & { noop?: boolean }) {
  return lostValidity
    ? {
        ...outcome,
        warnings: [
          ...outcome.warnings,
          'La efeméride dejó de estar verificada: revisá sus reservas y excepciones',
        ],
      }
    : outcome;
}

/**
 * Una cita manual afirma la fecha del registro. El instante de consulta va al día: así una orden
 * repetida con el mismo `requestId` sigue siendo idéntica y se reproduce en vez de rechazarse.
 */
const cited = (sources: ManualSource[], value: DateValue, now: Date): EphemerisSource[] =>
  sources.map((source) => ({
    ...source,
    value,
    retrievedAt: `${now.toISOString().slice(0, 10)}T00:00:00.000Z`,
  }));

const dateOf = (eph: Pick<Ephemeris, 'month' | 'day' | 'year' | 'precision'>): DateValue => ({
  ...(eph.year !== undefined && { year: eph.year }),
  ...(eph.month !== undefined && { month: eph.month }),
  ...(eph.day !== undefined && { day: eph.day }),
  precision: eph.precision,
});

export function createAdminEphemerides({
  store,
  catalog,
  service,
  recheck,
  now = () => new Date(),
  newId,
}: {
  store: EditorialStore;
  catalog: CatalogRepository;
  service: Pick<EditorialService, 'reserveDate' | 'releaseReservation' | 'listReservations'>;
  /** Consulta a los proveedores fuera de toda transacción (ver `recheckEphemeris`). */
  recheck: EphemerisRecheck;
  now?: () => Date;
  newId?: () => string;
}): AdminEphemerides {
  const ephemerides = createEphemerisService({ store, catalog, now, ...(newId && { newId }) });
  const current = async (id: string) => (await ephemerides.get(id)).data;

  return {
    async list({ range, ...filter }) {
      return ephemerides.list({ ...range, ...filter });
    },

    async get(id) {
      try {
        const { data, version } = await ephemerides.get(id);
        return { ephemeris: data, version, history: await ephemerides.history(id) };
      } catch (error) {
        if (error instanceof EditorialError && error.code === 'NOT_FOUND') return null;
        throw error;
      }
    },

    async register(input: ManualEphemerisInput, command) {
      const value = dateOf(input);
      const outcome = await ephemerides.register(
        {
          kind: input.kind,
          label: input.label,
          ...input.subject,
          value,
          recurrence: input.recurrence,
          entities: { artistIds: input.artistIds ?? [], workIds: input.workIds ?? [] },
          sources: cited(input.sources, value, now()),
          ...(input.mourning !== undefined && { mourning: input.mourning }),
          ...(input.priority && { priority: input.priority }),
        },
        command,
      );
      return adminOutcome(outcome);
    },

    async update(id, patch: EphemerisPatch, expectedVersion, command) {
      const order = { ...command, expectedVersion };
      if (patch.priority) {
        const { year, level } = patch.priority;
        return adminOutcome(await ephemerides.setPriority(id, year, level, order));
      }
      // Fuentes y entidades se completan sobre lo registrado; la versión esperada protege la lectura.
      const known = await current(id);
      const value = patch.date ?? dateOf(known);
      const domain: DomainPatch = {
        ...(patch.label !== undefined && { label: patch.label }),
        ...(patch.date && { value: patch.date }),
        ...((patch.artistIds || patch.workIds) && {
          entities: {
            ...known.entities,
            ...(patch.artistIds && { artistIds: patch.artistIds }),
            ...(patch.workIds && { workIds: patch.workIds }),
          },
        }),
        ...(patch.addSources && {
          sources: [...known.sources, ...cited(patch.addSources, value, now())],
        }),
        ...(patch.mourning !== undefined && { mourning: patch.mourning }),
      };
      return adminOutcome(await ephemerides.update(id, domain, order));
    },

    async verify(id, { expectedVersion }, command) {
      return adminOutcome(await ephemerides.verify(id, { ...command, expectedVersion }));
    },
    async reject(id, { expectedVersion }, command) {
      return adminOutcome(await ephemerides.reject(id, { ...command, expectedVersion }));
    },
    async reopen(id, { expectedVersion }, command) {
      return adminOutcome(await ephemerides.reopen(id, { ...command, expectedVersion }));
    },

    async reverify(id, { expectedVersion }, command: Command) {
      // Una orden repetida devuelve lo guardado sin volver a consultar a los proveedores: la
      // consulta nueva daría otras fuentes y la orden dejaría de ser la misma.
      if (command.requestId && !command.dryRun) {
        const previous = await store.get('REQ', command.requestId);
        const stored = previous?.data as
          { result?: { data?: Ephemeris; eventId?: string; lostValidity?: boolean } } | undefined;
        if (stored?.result) {
          if (stored.result.data?.id !== id) {
            throw new EditorialError(
              'REQUEST_REUSED',
              `requestId ${command.requestId} ya se usó con otra orden`,
            );
          }
          return adminOutcome({
            data: stored.result.data as Ephemeris,
            lostValidity: stored.result.lostValidity ?? false,
            ...(stored.result.eventId && { eventId: stored.result.eventId }),
            warnings: [],
            requestId: command.requestId,
            dryRun: false,
            replayed: true,
          });
        }
      }
      const known = await current(id);
      if (known.revision !== expectedVersion) {
        throw new EditorialError('VERSION_CONFLICT', `La efeméride ${id} cambió`);
      }
      const result = await recheck(known, { deadline: now().getTime() + API_RECHECK_MS });
      return adminOutcome(
        await ephemerides.recordCheck(id, result, { ...command, expectedVersion }),
      );
    },

    async collectionStatus() {
      return readCollectionStatus(store, now());
    },

    async reservations(range) {
      return service.listReservations(range);
    },
    async reserve(date, ephemerisId, { expectedVersion }, command) {
      return service.reserveDate(date, ephemerisId, { expectedVersion }, command);
    },
    async release(date, { expectedVersion, expectedEphemerisId }, command) {
      return service.releaseReservation(
        date,
        { expectedVersion, ...(expectedEphemerisId && { expectedEphemerisId }) },
        command,
      );
    },
  };
}

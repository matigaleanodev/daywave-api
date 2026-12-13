/** CLI de efemérides y reservas de fecha (sesión 08): solo traduce argumentos a la API protegida. */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { EPHEMERIS_ID_PATTERN, SOURCE_PROVIDERS } from '../ephemeris/model.ts';
import type { AdminRequest, AdminTransport } from './editorial-requests.ts';
import type { AdminMethod } from './route-table.ts';
import { AdminRequestError } from './signed-client.ts';

export const EVENTS_USAGE = `Uso: node scripts/events.ts <orden>   (API protegida; AWS_PROFILE y ADMIN_API_URL)
  list [--from=F --to=F] [--kind=K] [--priority=P0..P3] [--status=pending|verified|rejected] [--artist=A] [--work=W]
  show <efeméride> | collection   (estado de la recopilación mensual)
  add --kind=K --label=T (--slug=S | --artist=A | --work=W | --release-group=MBID | --wikidata=Q)
      [--month=M --day=D] [--year=N] [--recurrence=annual|once] [--priority=P --priority-year=N]
      [--artists=A,B] [--works=W,X] --source=proveedor:referencia[;medio] (repetible) [--mourning=yes|no]
  edit <efeméride> --expected-version=N [--label=T] [--month --day --year] [--priority --priority-year]
      [--artists] [--works] [--source=... (se agrega)] [--mourning=yes|no]
  verify <efeméride> --expected-version=N [--evidence=T]
  reject | reopen | reverify <efeméride> --expected-version=N
  reservations --from=F --to=F
  reserve <fecha> --ephemeris=EF --expected-version=N   (versión del día)
  release <fecha> --expected-version=N [--ephemeris=EF]
Opciones: --write  --reason=M  --request-id=ID  --json
Las escrituras requieren --reason. Sin --write todo es ensayo (dryRun): no se guarda nada.
La recopilación no corre desde acá: es un paso del tick editorial.`;

const options = {
  from: { type: 'string' },
  to: { type: 'string' },
  kind: { type: 'string' },
  priority: { type: 'string' },
  'priority-year': { type: 'string' },
  status: { type: 'string' },
  artist: { type: 'string' },
  work: { type: 'string' },
  slug: { type: 'string' },
  'release-group': { type: 'string' },
  wikidata: { type: 'string' },
  label: { type: 'string' },
  month: { type: 'string' },
  day: { type: 'string' },
  year: { type: 'string' },
  recurrence: { type: 'string' },
  artists: { type: 'string' },
  works: { type: 'string' },
  source: { type: 'string', multiple: true },
  mourning: { type: 'string' },
  evidence: { type: 'string' },
  ephemeris: { type: 'string' },
  reason: { type: 'string' },
  'request-id': { type: 'string' },
  'expected-version': { type: 'string' },
  json: { type: 'boolean', default: false },
  write: { type: 'boolean', default: false },
} as const;

export type EventsCliValues = {
  [K in keyof typeof options]?: (typeof options)[K] extends { multiple: true }
    ? string[]
    : (typeof options)[K] extends { type: 'boolean' }
      ? boolean
      : string;
};

class UsageError extends Error {
  override name = 'UsageError';
}

const need = (value: string | undefined, label: string): string => {
  if (!value?.trim()) throw new UsageError(`Falta ${label}`);
  return value;
};

const integer = (value: string, label: string): number => {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number)) {
    throw new UsageError(`${label} debe ser un número entero`);
  }
  return number;
};

const optionalInteger = (value: string | undefined, label: string) =>
  value === undefined ? undefined : integer(value, label);

const list = (value: string | undefined) =>
  value
    ?.split(',')
    .map((item) => item.trim())
    .filter(Boolean);

/** Quita las claves sin valor: la API rechaza campos desconocidos, no ausentes. */
const defined = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter((pair) => pair[1] !== undefined)) as T;

/** `proveedor:referencia[;medio]`. La referencia puede tener ":" (URL); el medio va tras el último ";". */
function sources(values: EventsCliValues) {
  return values.source?.map((raw) => {
    const separator = raw.indexOf(':');
    const provider = raw.slice(0, separator);
    if (!(SOURCE_PROVIDERS as readonly string[]).includes(provider)) {
      throw new UsageError(
        `--source: usar proveedor:referencia[;medio] con proveedor ${SOURCE_PROVIDERS.join('|')} (${raw})`,
      );
    }
    const rest = raw.slice(separator + 1);
    const cut = rest.lastIndexOf(';');
    const reference = cut < 0 ? rest : rest.slice(0, cut);
    const publisher = cut < 0 ? undefined : rest.slice(cut + 1).trim();
    if (!reference.trim()) throw new UsageError(`--source: falta la referencia (${raw})`);
    return defined({ provider, reference, publisher: publisher || undefined });
  });
}

function mourning(values: EventsCliValues) {
  if (values.mourning === undefined) return undefined;
  if (values.mourning === 'yes') return true;
  if (values.mourning === 'no') return false;
  throw new UsageError('--mourning debe ser yes o no');
}

function priority(values: EventsCliValues) {
  if (values.priority === undefined) return undefined;
  return {
    level: values.priority,
    year: integer(need(values['priority-year'], '--priority-year'), '--priority-year'),
  };
}

/** Fecha con la precisión de lo que se indicó: nunca se inventa el día ni el mes. */
function date(values: EventsCliValues) {
  const month = optionalInteger(values.month, '--month');
  const day = optionalInteger(values.day, '--day');
  const year = optionalInteger(values.year, '--year');
  if (month === undefined && day === undefined && year === undefined) return undefined;
  const precision = day !== undefined ? 'day' : month !== undefined ? 'month' : 'year';
  return defined({ month, day, year, precision });
}

const ephemerisPath = (id: string | undefined) => {
  if (!id || !EPHEMERIS_ID_PATTERN.test(id)) {
    throw new UsageError('Falta o no es válido el identificador de la efeméride (eph_...)');
  }
  return `/events/${id}`;
};

const datePath = (value: string | undefined) => {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new UsageError('Falta la fecha (YYYY-MM-DD)');
  }
  return `/days/${value}/reservation`;
};

export function eventsRequest(
  [name, first]: [string, string?],
  values: EventsCliValues,
): AdminRequest {
  const get = (path: string, query: Record<string, string | undefined> = {}): AdminRequest => ({
    method: 'GET',
    path,
    query: defined(query) as Record<string, string>,
  });
  const write = (method: AdminMethod, path: string, body: Record<string, unknown>) => ({
    method,
    path,
    body: {
      requestId: values['request-id'] ?? randomUUID(),
      dryRun: !values.write,
      reason: need(values.reason, '--reason'),
      ...defined(body),
    },
  });
  const version = () =>
    integer(need(values['expected-version'], '--expected-version'), '--expected-version');

  switch (name) {
    case 'list':
      return get('/events', {
        from: values.from,
        to: values.to,
        kind: values.kind,
        priority: values.priority,
        status: values.status,
        artistId: values.artist,
        workId: values.work,
      });
    case 'show':
      return get(ephemerisPath(first));
    case 'collection':
      return get('/events/collection');
    case 'reservations':
      return get('/reservations', { from: values.from, to: values.to });
    case 'add': {
      const when = date(values);
      if (!when) throw new UsageError('Falta la fecha: --month/--day y/o --year');
      const cited = sources(values);
      if (!cited?.length) throw new UsageError('Falta al menos una --source');
      return write('POST', '/events', {
        kind: need(values.kind, '--kind'),
        label: need(values.label, '--label'),
        slug: values.slug,
        artistId: values.artist,
        workId: values.work,
        releaseGroupMbid: values['release-group'],
        wikidata: values.wikidata,
        ...when,
        recurrence: values.recurrence ?? 'annual',
        priority: priority(values),
        artistIds: list(values.artists),
        workIds: list(values.works),
        sources: cited,
        mourning: mourning(values),
      });
    }
    case 'edit': {
      const path = ephemerisPath(first);
      const expectedVersion = version();
      const patch = defined({
        label: values.label,
        date: date(values),
        priority: priority(values),
        artistIds: list(values.artists),
        workIds: list(values.works),
        addSources: sources(values),
        mourning: mourning(values),
      });
      if (Object.keys(patch).length === 0) throw new UsageError('No hay nada que cambiar');
      return write('PATCH', path, { expectedVersion, ...patch });
    }
    case 'verify':
      return write('POST', `${ephemerisPath(first)}/verify`, {
        expectedVersion: version(),
        evidence: values.evidence,
      });
    case 'reject':
    case 'reopen':
    case 'reverify':
      return write('POST', `${ephemerisPath(first)}/${name}`, { expectedVersion: version() });
    case 'reserve': {
      const path = datePath(first);
      return write('PUT', path, {
        ephemerisId: need(values.ephemeris, '--ephemeris'),
        expectedVersion: version(),
      });
    }
    case 'release': {
      const path = datePath(first);
      return write('DELETE', path, {
        expectedVersion: version(),
        expectedEphemerisId: values.ephemeris,
      });
    }
    default:
      throw new UsageError(`Orden desconocida: ${name}`);
  }
}

export interface EventsCliDependencies {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  remote: AdminTransport;
}

export async function runEventsCli(
  argv: string[],
  { env, log, remote }: EventsCliDependencies,
): Promise<number> {
  try {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options });
    const [name, first] = positionals;
    if (!name || name === 'help') {
      log(EVENTS_USAGE);
      return 0;
    }
    const request = eventsRequest([name, first], values);
    if (!env.AWS_PROFILE) throw new UsageError('Indicar un AWS_PROFILE autorizado');
    log(JSON.stringify(await remote(request), null, 2));
    return 0;
  } catch (error) {
    if (error instanceof AdminRequestError) {
      log(JSON.stringify(error.body, null, 2));
      if (error.status === 409 && error.code === 'VERSION_CONFLICT') return 3;
      return [409, 410, 422, 423].includes(error.status) ? 2 : 1;
    }
    log(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    return 1;
  }
}

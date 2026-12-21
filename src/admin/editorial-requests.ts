import { randomUUID } from 'node:crypto';
import type { EditorialCliValues } from '../editorial/cli.ts';
import { identificationFromOptions } from '../editorial/identification.ts';
import type { AdminMethod } from './route-table.ts';

export interface AdminRequest {
  path: string;
  method: AdminMethod;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
}

export type AdminTransport = (request: AdminRequest) => Promise<unknown>;

/** Las operaciones de mantenimiento con rol separado conservan su transporte. */
export function usesEditorialApi(name: string, first?: string): boolean {
  return (
    !['load', 'rollback', 'tick', 'revalidate', 'availability', 'probe'].includes(name) &&
    !(name === 'bank' && first === 'refresh') &&
    !(name === 'alerts' && first !== undefined)
  );
}

export function editorialRequest(
  [name, first, second]: [string, string | undefined, string | undefined],
  values: EditorialCliValues,
): AdminRequest {
  const need = (value: string | undefined, label: string): string => {
    if (!value?.trim()) throw new Error(`Falta ${label}`);
    return value;
  };
  const encoded = (value: string | undefined, label: string) => {
    const segment = need(value, label);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,99}$/.test(segment)) {
      throw new Error(`${label}: identificador no válido`);
    }
    return encodeURIComponent(segment);
  };
  const integer = (value: string | undefined, label: string) => {
    const raw = need(value, label);
    const number = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(number)) {
      throw new Error(`${label} debe ser un número entero`);
    }
    return number;
  };
  const entry = () => `/entries/${encoded(first, 'la entrada')}`;
  const date = () => `/days/${encoded(first, 'la fecha')}`;
  const get = (path: string, query: Record<string, string | undefined> = {}): AdminRequest => ({
    method: 'GET',
    path,
    query: Object.fromEntries(
      Object.entries(query).filter((pair): pair is [string, string] => pair[1] !== undefined),
    ),
  });
  const write = (
    method: AdminMethod,
    path: string,
    body: Record<string, unknown>,
    decision = true,
  ): AdminRequest => ({
    method,
    path,
    body: {
      requestId: values['request-id'] ?? randomUUID(),
      dryRun: !values.write,
      ...(decision
        ? { reason: need(values.reason, '--reason') }
        : values.reason && { reason: values.reason }),
      ...body,
    },
  });
  const revision = () => integer(values['expected-revision'], '--expected-revision');
  const version = () => integer(values['expected-version'], '--expected-version');
  const accept = values.accept?.split(',').filter(Boolean);
  const occupant = () =>
    values['expected-entry-id'] !== undefined && {
      expectedEntryId: values['expected-entry-id'] === 'none' ? null : values['expected-entry-id'],
    };
  const origin = () =>
    values['source-date'] !== undefined || values['expected-source-version'] !== undefined
      ? {
          expectedSource: {
            date: need(values['source-date'], '--source-date'),
            version: integer(values['expected-source-version'], '--expected-source-version'),
          },
        }
      : {};
  const content = {
    ...(values.recording && { recordingId: values.recording }),
    ...((values['notes-es'] || values['notes-en']) && {
      notes: { es: values['notes-es'], en: values['notes-en'] },
    }),
    ...(values.rationale && { rationale: values.rationale }),
    ...(values['date-bound'] && { dateBound: values['date-bound'] }),
  };
  switch (name) {
    case 'works':
      return get('/works', { q: values.query, status: values.status, artistId: values.artist });
    case 'work':
      return get(`/works/${encoded(first, 'la obra')}`);
    case 'work-add':
      return write('POST', '/works', {
        title: need(values.title, '--title'),
        artist: need(values.artist, '--artist'),
        ...(values.album && { album: values.album }),
        ...(values.year && { year: integer(values.year, '--year') }),
      });
    case 'work-correct':
      return write('PATCH', `/works/${encoded(first, 'la obra')}`, {
        field: need(values.field, '--field'),
        value: need(values.value, '--value'),
        source: need(values.source, '--source'),
        expectedVersion: version(),
      });
    case 'work-enrich':
      return write('POST', `/works/${encoded(first, 'la obra')}/enrich`, {
        expectedVersion: version(),
      });
    case 'link': {
      // Identificación propia: nunca IDs, URI ni URL de Spotify (política de cero persistencia).
      const { identification, tolerate } = identificationFromOptions(values);
      return write('PUT', `/works/${encoded(values.work, '--work')}/spotify`, {
        recordingId: need(first, 'la grabación'),
        identification,
        ...(tolerate && { tolerate }),
        expectedVersion: version(),
        expectedLinkVersion: integer(values['expected-link-version'], '--expected-link-version'),
        ...(values.override && { override: true }),
      });
    }
    case 'entries':
      return get('/entries', { state: values.status });
    case 'show':
      return get(entry());
    case 'calendar':
      return get('/calendar', { from: need(values.from, '--from'), to: need(values.to, '--to') });
    case 'why':
      return get(`${date()}/decision`);
    case 'history':
      return get('/history', {
        date: values.date,
        workId: values.work,
        entryId: values.entry,
        year: values.year,
      });
    case 'alerts':
      return get('/alerts', { level: values.level, status: values.status });
    case 'x-text':
      return get(`/editions/${encoded(first ?? values.date, 'la fecha')}/x`);
    case 'x-next':
      return get('/x/next', { from: values.from, count: values.count });
    case 'propose':
      return write('POST', '/entries', { workId: need(values.work, '--work'), ...content }, false);
    case 'revise':
      return write('PATCH', entry(), {
        ...content,
        expectedRevision: revision(),
        ...(values.approve && { approve: true }),
      });
    case 'approve':
      return write('POST', `${entry()}/approve`, {
        expectedRevision: revision(),
        ...(accept && { accept }),
      });
    case 'reject':
      return write('POST', `${entry()}/reject`, { expectedRevision: revision() });
    case 'assign':
    case 'replace':
      return write('PUT', date(), {
        entryId: need(second, 'la entrada'),
        replace: name === 'replace',
        expectedVersion: version(),
        ...(values.override && { override: true }),
        ...(accept && { accept }),
        ...occupant(),
        ...origin(),
        ...(values.exception && {
          exception: {
            kind: values.exception,
            reason: need(values['exception-reason'], '--exception-reason'),
            evidence: values.evidence,
            ...(values.ephemeris && { ephemerisId: values.ephemeris }),
          },
        }),
        ...(values.ephemeris && !values.exception && { ephemerisId: values.ephemeris }),
      });
    case 'postpone':
      return write('POST', `${date()}/postpone`, {
        expectedVersion: version(),
        ...(values.override && { override: true }),
        ...occupant(),
      });
    case 'pin':
    case 'unpin':
      return write(name === 'pin' ? 'PUT' : 'DELETE', `${date()}/pin`, {
        expectedVersion: version(),
        ...occupant(),
      });
    case 'veto':
    case 'unveto':
      if (first !== 'work' && first !== 'artist') throw new Error('Indicar work o artist');
      return write(
        name === 'veto' ? 'PUT' : 'DELETE',
        `/vetoes/${first}/${encoded(second, 'el identificador')}`,
        {},
      );
    case 'bank':
      if (!first || first === 'show') return get('/bank');
      if (first !== 'set' || second === undefined)
        throw new Error('Indicar bank show o bank set <lista>');
      return write('PUT', '/bank', {
        entryIds: second.split(',').filter(Boolean),
        expectedVersion: version(),
      });
    case 'x-note':
      if (!values.text && !values.approve) throw new Error('Indicar --text o --approve');
      return write('PUT', `${entry()}/x-note`, {
        ...(values.text && { text: values.text }),
        ...(values.approve && { approve: true }),
        expectedXRevision: integer(values['expected-x-revision'], '--expected-x-revision'),
      });
    case 'extras':
      return get('/extras', { year: values.year, from: values.from, to: values.to });
    case 'extra':
      return get(`/extras/${encoded(first, 'la fecha')}/${encoded(second, 'la extraordinaria')}`);
    case 'extra-add':
      return write('POST', '/extras', {
        date: need(first, 'la fecha'),
        publishAt: need(values['publish-at'], '--publish-at'),
        workId: need(values.work, '--work'),
        ...(values.recording && { recordingId: values.recording }),
        notes: {
          es: need(values['notes-es'], '--notes-es'),
          en: need(values['notes-en'], '--notes-en'),
        },
        ...(values.ephemeris && { ephemerisId: values.ephemeris }),
        ...(values['guide-version'] && { guideVersion: values['guide-version'] }),
        ...(values['prompt-version'] && { promptVersion: values['prompt-version'] }),
        ...(values.exception && {
          exception: {
            kind: values.exception,
            reason: need(values['exception-reason'], '--exception-reason'),
            ...(values.evidence && { evidence: values.evidence }),
          },
        }),
        ...(accept && { accept }),
      });
    default:
      throw new Error(`Orden desconocida: ${name}`);
  }
}

/**
 * Archivo de identificaciones propias aprobadas por Mati (por ejemplo,
 * `identificaciones-2027-01.json` del workspace). Lo usa la limpieza para convertir los `LINK`
 * legados con la identificación y las tolerancias aprobadas en lugar de `verified` sin más.
 *
 * Solo datos propios: grabación, fecha o respaldo, identificación, tolerancias y la referencia a
 * la aprobación. Nunca IDs, URI ni URL de Spotify. Las entradas `pending` documentan decisiones
 * abiertas (motivos conocidos) y nunca se aplican.
 */
import { isToleratedReason, TOLERABLE_REASONS, type ToleratedReason } from '../links/playback.ts';
import type { Link } from '../editorial/types.ts';
import { findSpotifyData, safePath } from './spotify-data.ts';

export const IDENTIFICATIONS_KIND = 'daywave-spotify-identifications';
export const IDENTIFICATIONS_VERSION = 1;

/** Lo que se aplica a una grabación. */
export interface PlannedIdentification {
  recordingId: string;
  /** Fecha `AAAA-MM-DD` o `respaldo N` (1 a 7). */
  slot: string;
  identification: Link['identification'];
  tolerate?: ToleratedReason[];
}

/** Decisión abierta: se informa y la grabación queda como la deje la limpieza (`verified`). */
export interface PendingIdentification {
  recordingId: string;
  slot: string;
  knownReasons: ToleratedReason[];
}

export interface IdentificationFile {
  apply: Map<string, PlannedIdentification>;
  pending: PendingIdentification[];
}

const RECORDING_ID = /^rec_[A-Za-z0-9_-]{6,32}$/;
const SLOT = /^(\d{4}-\d{2}-\d{2}|respaldo [1-7])$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Un ID de pista de Spotify suelto (22 caracteres base62) en cualquier texto. */
const BARE_SPOTIFY_ID = /(^|[^A-Za-z0-9])[A-Za-z0-9]{22}([^A-Za-z0-9]|$)/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Rutas con textos que parecen un ID suelto de Spotify (sin valores). */
function bareIdPaths(value: unknown, path: string, found: string[]) {
  if (typeof value === 'string') {
    if (BARE_SPOTIFY_ID.test(value)) found.push(path);
  } else if (Array.isArray(value)) {
    value.forEach((inner, index) => bareIdPaths(inner, `${path}[${index}]`, found));
  } else if (isRecord(value)) {
    for (const [key, inner] of Object.entries(value)) {
      bareIdPaths(inner, path ? `${path}.${key}` : key, found);
    }
  }
}

function reasonsOf(value: unknown, at: string, errors: string[]): ToleratedReason[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    errors.push(`${at}: must be a list`);
    return [];
  }
  const invalid = value.filter((reason) => !isToleratedReason(reason));
  if (invalid.length > 0) {
    errors.push(`${at}: only ${TOLERABLE_REASONS.join(', ')} are allowed`);
    return [];
  }
  return [...new Set(value as ToleratedReason[])].sort();
}

function approvalErrors(value: unknown, at: string): string[] {
  if (!isRecord(value)) return [`${at}: an accepted identification needs Mati's approval`];
  const errors: string[] = [];
  if (value.by !== 'Mati') errors.push(`${at}.by: must be Mati`);
  if (typeof value.date !== 'string' || !ISO_DATE.test(value.date)) {
    errors.push(`${at}.date: must be AAAA-MM-DD`);
  }
  for (const field of ['source', 'quote'] as const) {
    if (typeof value[field] !== 'string' || value[field].trim() === '') {
      errors.push(`${at}.${field}: required`);
    }
  }
  return errors;
}

/**
 * Valida y normaliza el archivo. Devuelve los errores (sin valores de Spotify: solo rutas) o el
 * plan. Un archivo con datos de Spotify se rechaza entero.
 */
export function parseIdentifications(
  input: unknown,
): { ok: true; value: IdentificationFile } | { ok: false; errors: string[] } {
  const spotify = [...findSpotifyData(input)];
  bareIdPaths(input, '', spotify);
  if (spotify.length > 0) {
    const paths = [...new Set(spotify.map((path) => safePath(path) || '<root>'))];
    return { ok: false, errors: [`Spotify data is not allowed (at ${paths.join(', ')})`] };
  }
  if (!isRecord(input)) return { ok: false, errors: ['the file must be a JSON object'] };
  const errors: string[] = [];
  if (input.kind !== IDENTIFICATIONS_KIND) errors.push(`kind: must be ${IDENTIFICATIONS_KIND}`);
  if (input.version !== IDENTIFICATIONS_VERSION) {
    errors.push(`version: must be ${IDENTIFICATIONS_VERSION}`);
  }
  const lists = { identifications: input.identifications, pending: input.pending ?? [] };
  for (const [name, list] of Object.entries(lists)) {
    if (!Array.isArray(list)) errors.push(`${name}: must be a list`);
  }
  if (errors.length > 0) return { ok: false, errors };

  const seen = new Set<string>();
  const common = (entry: unknown, at: string) => {
    if (!isRecord(entry)) {
      errors.push(`${at}: must be an object`);
      return undefined;
    }
    const { recordingId, slot } = entry;
    if (typeof recordingId !== 'string' || !RECORDING_ID.test(recordingId)) {
      errors.push(`${at}.recordingId: must be an own recording id (rec_…)`);
      return undefined;
    }
    if (seen.has(recordingId)) errors.push(`${at}.recordingId: ${recordingId} is listed twice`);
    seen.add(recordingId);
    if (typeof slot !== 'string' || !SLOT.test(slot)) {
      errors.push(`${at}.slot: must be AAAA-MM-DD or "respaldo N" (1 to 7)`);
    }
    return { entry, recordingId, slot: String(slot) };
  };

  const apply = new Map<string, PlannedIdentification>();
  (lists.identifications as unknown[]).forEach((raw, index) => {
    const at = `identifications[${index}]`;
    const base = common(raw, at);
    if (!base) return;
    const { entry, recordingId, slot } = base;
    const tolerate = reasonsOf(entry.tolerate, `${at}.tolerate`, errors);
    if (entry.identification === 'verified') {
      if (tolerate.length > 0) errors.push(`${at}.tolerate: verified admits no tolerances`);
      apply.set(recordingId, { recordingId, slot, identification: 'verified' });
      return;
    }
    if (entry.identification !== 'accepted') {
      errors.push(`${at}.identification: must be verified or accepted`);
      return;
    }
    if (!Array.isArray(entry.tolerate) || entry.tolerate.length === 0) {
      errors.push(`${at}.tolerate: accepted needs at least one tolerance`);
    }
    errors.push(...approvalErrors(entry.approval, `${at}.approval`));
    apply.set(recordingId, { recordingId, slot, identification: 'accepted', tolerate });
  });

  const pending: PendingIdentification[] = [];
  (lists.pending as unknown[]).forEach((raw, index) => {
    const at = `pending[${index}]`;
    const base = common(raw, at);
    if (!base) return;
    const knownReasons = reasonsOf(base.entry.knownReasons, `${at}.knownReasons`, errors);
    pending.push({ recordingId: base.recordingId, slot: base.slot, knownReasons });
  });

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { apply, pending } };
}

/** Lo que dice el archivo para un `LINK` (`spotify#<grabación>`), si lo lista. */
export const plannedFor = (file: IdentificationFile | undefined, linkDate: string) =>
  linkDate.startsWith('spotify#') ? file?.apply.get(linkDate.slice('spotify#'.length)) : undefined;

/**
 * Orden equivalente para un `LINK` que ya tiene la forma propia (después de la limpieza). Por la
 * API administrativa (`AWS_PROFILE` y `ADMIN_API_URL`) lleva además obra, versiones y motivo.
 */
export const linkCommandOf = (planned: PlannedIdentification) =>
  `node scripts/editorial.ts link ${planned.recordingId} --identification=${planned.identification}` +
  (planned.tolerate && planned.tolerate.length > 0
    ? ` --tolerate=${planned.tolerate.join(',')}`
    : '') +
  ' --work=<obra> --expected-version=<N> --expected-link-version=<L> --reason=<motivo> --write';

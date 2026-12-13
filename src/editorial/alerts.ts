/**
 * Incidencias editoriales (T-6): una por clave estable en `ALERT/<clave>`, abierta o resuelta,
 * con su último aviso. Abrir dos veces la misma no reenvía nada; un cambio de nivel o de resumen,
 * una reapertura o el plazo de recordatorio de su nivel sí. El aviso es un único mensaje SNS por
 * tick con todo lo pendiente. Si SNS falla, la incidencia sigue guardada y pendiente: el próximo
 * tick reintenta. Entre publicar y marcar puede haber un corte: el aviso es «al menos una vez».
 *
 * Resumen y detalle van a logs y correo: nunca títulos ni artistas, solo fechas, IDs y códigos.
 */
import { createHash } from 'node:crypto';
import { isIsoDate, type IsoDate } from '../shared/dates.ts';
import { EditorialConflictError, type EditorialStore, type Item } from './store.ts';

export const ALERT_PARTITION = 'ALERT';

export const ALERT_LEVELS = ['operational', 'decision', 'critical'] as const;
export type AlertLevel = (typeof ALERT_LEVELS)[number];

export const ALERT_KINDS = [
  'close-failed',
  'schedule-gap',
  'pinned-compromised',
  'link-unavailable',
  'bank-short',
  'contingency-applied',
  'protected-date-changed',
  'x-post-changed',
  'job-failed',
  'nothing-publishable',
  'review-due',
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

const DAY_MS = 86_400_000;
/** Operativo: solo al abrirse. Requiere decisión: cada 3 días. Crítico: cada día. */
export const ALERT_REMINDER_MS: Record<AlertLevel, number | null> = {
  operational: null,
  decision: 3 * DAY_MS,
  critical: DAY_MS,
};

const LEVEL_LABEL: Record<AlertLevel, string> = {
  operational: 'operativo',
  decision: 'requiere decisión',
  critical: 'crítico',
};
const SEVERITY: Record<AlertLevel, number> = { operational: 0, decision: 1, critical: 2 };

export type AlertDetail = Record<string, string | number | boolean>;

export interface AlertInput {
  kind: AlertKind;
  /** `<kind>` o `<kind>#<alcance>`; misma incidencia, misma clave. */
  key: string;
  level: AlertLevel;
  summary: string;
  date?: IsoDate;
  detail?: AlertDetail;
}

export interface AlertNotification {
  pending: boolean;
  /** Avisos enviados por esta incidencia. */
  count: number;
  lastAt?: string;
  /** Intentos fallidos desde el último envío. */
  attempts: number;
  lastError?: string;
  lastAttemptAt?: string;
}

export interface Alert extends AlertInput {
  status: 'open' | 'resolved';
  /** Resume nivel, resumen y fecha: lo que justifica volver a avisar. */
  fingerprint: string;
  openedAt: string;
  updatedAt: string;
  resolvedAt?: string;
  resolution?: string;
  reopenCount: number;
  /** Instante del último aviso de apertura o reapertura (para el texto del correo). */
  reopenedAt?: string;
  notification: AlertNotification;
}

export type AlertChange = 'opened' | 'updated' | 'reopened' | 'unchanged';

export interface AlertMessage {
  subject: string;
  body: string;
}

/** Puerto de envío (SNS en producción). */
export interface AlertNotifier {
  publish(message: AlertMessage): Promise<void>;
}

export type FlushResult =
  | { status: 'idle'; alerts: 0 }
  | { status: 'sent'; alerts: number }
  | { status: 'failed'; alerts: number; error: string };

export interface SyncResult {
  opened: number;
  updated: number;
  reopened: number;
  resolved: number;
  unchanged: number;
}

export class AlertValidationError extends Error {
  constructor(detail: string) {
    super(`Aviso no válido: ${detail}`);
    this.name = 'AlertValidationError';
  }
}

const KEY = /^[a-z][a-z-]*(#[A-Za-z0-9_.:-]{1,80}){0,3}$/;
const MAX_SUMMARY = 300;
const MAX_DETAIL_FIELDS = 12;
const MAX_ATTEMPTS = 5;
/** Incidencias listadas en un correo; el resto se resume con un recuento. */
const MAX_LISTED = 40;
const MAX_SUBJECT = 100;

const canonical = (value: unknown) =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  );

const fingerprintOf = ({ kind, level, summary, date }: AlertInput) =>
  createHash('sha256')
    .update(canonical({ kind, level, summary, date: date ?? null }))
    .digest('hex')
    .slice(0, 16);

function validate(input: AlertInput): AlertInput {
  const fail = (detail: string): never => {
    throw new AlertValidationError(detail);
  };
  if (!ALERT_KINDS.includes(input.kind)) fail(`tipo desconocido ${String(input.kind)}`);
  if (!ALERT_LEVELS.includes(input.level)) fail(`nivel desconocido ${String(input.level)}`);
  if (typeof input.key !== 'string' || input.key.length > 200 || !KEY.test(input.key)) {
    fail('clave con formato inválido');
  }
  if (input.key !== input.kind && !input.key.startsWith(`${input.kind}#`)) {
    fail('la clave debe empezar con su tipo');
  }
  const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
  if (!summary || summary.length > MAX_SUMMARY || /[\r\n]/.test(summary)) {
    fail('resumen vacío, multilínea o largo');
  }
  if (input.date !== undefined && !isIsoDate(input.date)) fail('fecha inválida');
  const detail = input.detail ?? {};
  const entries = Object.entries(detail);
  if (entries.length > MAX_DETAIL_FIELDS) fail('detalle con demasiados campos');
  for (const [field, value] of entries) {
    const ok =
      (typeof value === 'string' && value.length <= 200 && !/[\r\n]/.test(value)) ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value));
    if (!/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(field) || !ok) fail(`detalle ${field} inválido`);
  }
  return {
    kind: input.kind,
    key: input.key,
    level: input.level,
    summary,
    ...(input.date !== undefined && { date: input.date }),
    ...(entries.length > 0 && { detail: { ...detail } }),
  };
}

const errorName = (error: unknown) =>
  (error instanceof Error ? error.name : 'Error').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80) ||
  'Error';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createAlertService({
  store,
  now = () => new Date(),
}: {
  store: EditorialStore;
  now?: () => Date;
}) {
  const stamp = () => now().toISOString();

  async function read(key: string): Promise<{ alert: Alert | null; version: number | null }> {
    const item = await store.get(ALERT_PARTITION, key);
    return item
      ? { alert: item.data as Alert, version: item.version ?? 0 }
      : { alert: null, version: null };
  }

  async function write(alert: Alert, version: number | null) {
    const item: Item = {
      pk: ALERT_PARTITION,
      date: alert.key,
      version: (version ?? 0) + 1,
      data: JSON.parse(JSON.stringify(alert)) as unknown,
    };
    await store.transact([{ type: 'put', item, expect: version ?? 'absent' }]);
  }

  /** Lee, decide y escribe condicionado a la versión leída; repite si otro escribió antes. */
  /** Copia sin los campos opcionales de la entrada, que la nueva entrada reemplaza enteros. */
  function withoutInputFields(current: Alert): Alert {
    const copy = { ...current };
    delete copy.detail;
    delete copy.date;
    return copy;
  }

  async function update<T>(
    key: string,
    decide: (current: Alert | null) => { next: Alert | null; result: T },
  ): Promise<T> {
    let lastConflict: unknown;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const { alert, version } = await read(key);
      const { next, result } = decide(alert ? structuredClone(alert) : null);
      if (!next) return result;
      try {
        await write(next, version);
        return result;
      } catch (error) {
        if (!(error instanceof EditorialConflictError)) throw error;
        lastConflict = error;
        await sleep(5 * (attempt + 1) + Math.random() * 10);
      }
    }
    throw lastConflict;
  }

  async function raise(raw: AlertInput): Promise<{ alert: Alert; change: AlertChange }> {
    const input = validate(raw);
    const fingerprint = fingerprintOf(input);
    return update<{ alert: Alert; change: AlertChange }>(input.key, (current) => {
      const at = stamp();
      if (!current) {
        const alert: Alert = {
          ...input,
          status: 'open',
          fingerprint,
          openedAt: at,
          updatedAt: at,
          reopenCount: 0,
          notification: { pending: true, count: 0, attempts: 0 },
        };
        return { next: alert, result: { alert, change: 'opened' as const } };
      }
      if (current.status === 'resolved') {
        const rest = withoutInputFields(current);
        delete rest.resolvedAt;
        delete rest.resolution;
        const alert: Alert = {
          ...rest,
          ...input,
          status: 'open',
          fingerprint,
          updatedAt: at,
          reopenedAt: at,
          reopenCount: current.reopenCount + 1,
          notification: { ...current.notification, pending: true },
        };
        return { next: alert, result: { alert, change: 'reopened' as const } };
      }
      const sameDetail = canonical(current.detail ?? null) === canonical(input.detail ?? null);
      if (current.fingerprint === fingerprint && sameDetail) {
        return { next: null, result: { alert: current, change: 'unchanged' as const } };
      }
      const rest = withoutInputFields(current);
      const alert: Alert = {
        ...rest,
        ...input,
        fingerprint,
        updatedAt: at,
        notification: {
          ...current.notification,
          pending: current.notification.pending || current.fingerprint !== fingerprint,
        },
      };
      return { next: alert, result: { alert, change: 'updated' as const } };
    });
  }

  async function resolve(
    key: string,
    reason: string,
  ): Promise<{ alert: Alert | null; change: 'resolved' | 'unchanged' | 'missing' }> {
    const resolution = reason
      .trim()
      .slice(0, MAX_SUMMARY)
      .replace(/[\r\n]+/g, ' ');
    if (!resolution) throw new AlertValidationError('falta el motivo de la resolución');
    return update<{ alert: Alert | null; change: 'resolved' | 'unchanged' | 'missing' }>(
      key,
      (current) => {
        if (!current) return { next: null, result: { alert: null, change: 'missing' as const } };
        if (current.status === 'resolved') {
          return { next: null, result: { alert: current, change: 'unchanged' as const } };
        }
        const at = stamp();
        const alert: Alert = {
          ...current,
          status: 'resolved',
          resolvedAt: at,
          resolution,
          updatedAt: at,
          notification: { ...current.notification, pending: false },
        };
        return { next: alert, result: { alert, change: 'resolved' as const } };
      },
    );
  }

  async function all(): Promise<Alert[]> {
    return (await store.list(ALERT_PARTITION)).map((item) => item.data as Alert);
  }

  async function list({
    level,
    status = 'open',
  }: { level?: AlertLevel; status?: 'open' | 'resolved' | 'all' } = {}): Promise<Alert[]> {
    return (await all())
      .filter((a) => (status === 'all' || a.status === status) && (!level || a.level === level))
      .sort(
        (a, b) =>
          SEVERITY[b.level] - SEVERITY[a.level] ||
          a.openedAt.localeCompare(b.openedAt) ||
          a.key.localeCompare(b.key),
      );
  }

  async function get(key: string): Promise<Alert | null> {
    return (await read(key)).alert;
  }

  /**
   * Abre o actualiza las incidencias de `inputs` y resuelve las abiertas de ese tipo que ya no
   * aparecen. `within` acota qué claves revisó el paso: lo que no miró no se resuelve.
   */
  async function sync(
    kind: AlertKind,
    inputs: readonly AlertInput[],
    { within = () => true }: { within?: (key: string) => boolean } = {},
  ): Promise<SyncResult> {
    if (inputs.some((input) => input.kind !== kind)) {
      throw new AlertValidationError(`sync de ${kind} con incidencias de otro tipo`);
    }
    const result: SyncResult = { opened: 0, updated: 0, reopened: 0, resolved: 0, unchanged: 0 };
    const present = new Set<string>();
    for (const input of inputs) {
      const { change } = await raise(input);
      result[change] += 1;
      present.add(input.key);
    }
    for (const alert of await list()) {
      if (alert.kind !== kind || present.has(alert.key) || !within(alert.key)) continue;
      if ((await resolve(alert.key, 'la condición ya no se cumple')).change === 'resolved') {
        result.resolved += 1;
      }
    }
    return result;
  }

  function due(alert: Alert, at: number): 'new' | 'reminder' | null {
    if (alert.status !== 'open') return null;
    if (alert.notification.pending) return 'new';
    const every = ALERT_REMINDER_MS[alert.level];
    const last = alert.notification.lastAt;
    if (every === null || !last) return null;
    return at - Date.parse(last) >= every ? 'reminder' : null;
  }

  function compose(items: { alert: Alert; reason: 'new' | 'reminder' }[]): AlertMessage {
    const top = items.reduce<AlertLevel>(
      (max, { alert }) => (SEVERITY[alert.level] > SEVERITY[max] ? alert.level : max),
      'operational',
    );
    const subject = `Daywave: ${items.length} aviso${items.length === 1 ? '' : 's'} (${LEVEL_LABEL[top]})`;
    const lines = items.slice(0, MAX_LISTED).map(({ alert, reason }) => {
      const tag = reason === 'reminder' ? 'recordatorio' : alert.reopenedAt ? 'reabierta' : 'nueva';
      return `- [${LEVEL_LABEL[alert.level]}] ${alert.key}: ${alert.summary} (${tag})`;
    });
    if (items.length > MAX_LISTED) lines.push(`- y ${items.length - MAX_LISTED} más`);
    const body = [
      'Incidencias editoriales de Daywave:',
      '',
      ...lines,
      '',
      'Detalle: node scripts/editorial.ts alerts',
      'Resolver a mano: node scripts/editorial.ts alerts resolve <clave> --reason=M --write',
    ].join('\n');
    return { subject: subject.slice(0, MAX_SUBJECT), body };
  }

  /** Envía en un solo mensaje lo pendiente y los recordatorios vencidos. */
  async function flush(notifier: AlertNotifier): Promise<FlushResult> {
    const at = now().getTime();
    const items = (await list())
      .map((alert) => ({ alert, reason: due(alert, at) }))
      .filter((i): i is { alert: Alert; reason: 'new' | 'reminder' } => i.reason !== null);
    if (items.length === 0) return { status: 'idle', alerts: 0 };

    try {
      await notifier.publish(compose(items));
    } catch (error) {
      const name = errorName(error);
      for (const { alert } of items) {
        await update(alert.key, (current) => {
          if (!current || current.status !== 'open') return { next: null, result: undefined };
          current.notification = {
            ...current.notification,
            pending: current.notification.pending || due(current, at) !== null,
            attempts: current.notification.attempts + 1,
            lastError: name,
            lastAttemptAt: new Date(at).toISOString(),
          };
          return { next: current, result: undefined };
        });
      }
      return { status: 'failed', alerts: items.length, error: name };
    }

    const sentAt = new Date(at).toISOString();
    for (const { alert } of items) {
      await update(alert.key, (current) => {
        // Si cambió mientras se enviaba, lo nuevo sigue pendiente para el próximo tick.
        if (!current || current.status !== 'open' || current.fingerprint !== alert.fingerprint) {
          return { next: null, result: undefined };
        }
        const notification = { ...current.notification };
        delete notification.lastError;
        delete notification.lastAttemptAt;
        current.notification = {
          ...notification,
          pending: false,
          count: notification.count + 1,
          lastAt: sentAt,
          attempts: 0,
        };
        delete current.reopenedAt;
        return { next: current, result: undefined };
      });
    }
    return { status: 'sent', alerts: items.length };
  }

  return { raise, resolve, sync, list, get, flush };
}

export type AlertService = ReturnType<typeof createAlertService>;

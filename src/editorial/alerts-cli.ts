/**
 * Órdenes `alerts` y `tick` de la CLI editorial. Solo traducen argumentos: las reglas viven en
 * alerts.ts y tick.ts. Sin `--write` no se guarda nada.
 */
import { ALERT_LEVELS, createAlertService, type Alert, type AlertLevel } from './alerts.ts';
import type { EditorialStore } from './store.ts';
import { setTickEnabled, tickStatus } from './tick.ts';

export const ALERTS_USAGE = `  alerts [--level=operational|decision|critical] [--status=open|resolved|all]
  alerts show <clave> | alerts resolve <clave> --reason=M
  tick status | tick enable --reason=M | tick disable --reason=M
      (enable solo con el modelo editorial activo; el Scheduler sigue aparte)`;

export interface OperationsCliValues {
  level?: string | undefined;
  status?: string | undefined;
  reason?: string | undefined;
  write: boolean;
  json: boolean;
}

export class OperationsUsageError extends Error {}

const LEVEL_LABEL: Record<AlertLevel, string> = {
  operational: 'operativo',
  decision: 'requiere decisión',
  critical: 'crítico',
};

const STATUSES = ['open', 'resolved', 'all'] as const;

function line(alert: Alert): string {
  const flags = [
    alert.status === 'resolved' ? `resuelta ${alert.resolvedAt ?? ''}`.trim() : null,
    alert.notification.exhausted
      ? 'entrega agotada: revisión manual'
      : alert.notification.pending
        ? 'aviso pendiente'
        : null,
    alert.notification.attempts > 0 ? `${alert.notification.attempts} intento(s) de envío` : null,
    alert.reopenCount > 0 ? `reabierta ${alert.reopenCount}` : null,
  ].filter(Boolean);
  return `[${LEVEL_LABEL[alert.level]}] ${alert.key}: ${alert.summary}${flags.length > 0 ? ` (${flags.join(', ')})` : ''}`;
}

export async function runOperationsCommand(
  name: 'alerts' | 'tick',
  [sub, key]: (string | undefined)[],
  {
    store,
    now = () => new Date(),
    values,
    log,
  }: {
    store: EditorialStore;
    now?: () => Date;
    values: OperationsCliValues;
    log: (line: string) => void;
  },
): Promise<number> {
  const out = (value: unknown, text: () => string) =>
    log(values.json ? JSON.stringify(value, null, 2) : text());
  const reason = () => {
    if (!values.reason?.trim()) throw new OperationsUsageError('Falta --reason');
    return values.reason;
  };

  if (name === 'alerts') {
    const alerts = createAlertService({ store, now });
    if (sub === undefined) {
      const level = values.level as AlertLevel | undefined;
      if (level !== undefined && !ALERT_LEVELS.includes(level)) {
        throw new OperationsUsageError(`Nivel desconocido: ${level}`);
      }
      const status = (values.status ?? 'open') as (typeof STATUSES)[number];
      if (!STATUSES.includes(status))
        throw new OperationsUsageError(`Estado desconocido: ${status}`);
      const list = await alerts.list({ ...(level && { level }), status });
      out(list, () =>
        list.length === 0
          ? 'Sin avisos.'
          : [`${list.length} aviso(s):`, ...list.map(line)].join('\n'),
      );
      return 0;
    }
    if (sub === 'show' || sub === 'resolve') {
      if (!key) throw new OperationsUsageError('Falta la clave del aviso');
      const alert = await alerts.get(key);
      if (!alert) {
        log(`NOT_FOUND: no hay un aviso con la clave ${key}`);
        return 1;
      }
      if (sub === 'show') {
        out(alert, () => JSON.stringify(alert, null, 2));
        return 0;
      }
      const why = reason();
      if (alert.status === 'resolved') {
        out({ change: 'unchanged', alert }, () => `Ya estaba resuelta: ${line(alert)}`);
        return 0;
      }
      if (!values.write) {
        out({ dryRun: true, change: 'resolved', alert }, () =>
          [`Dry-run: se resolvería ${line(alert)}`, 'Agregar --write para guardarlo.'].join('\n'),
        );
        return 0;
      }
      const result = await alerts.resolve(key, why);
      out(result, () =>
        [
          `Resuelta: ${alert.key}.`,
          'Si el tick vuelve a detectar el problema, la incidencia se reabre y se avisa de nuevo.',
        ].join('\n'),
      );
      return 0;
    }
    throw new OperationsUsageError(`Orden desconocida: alerts ${sub}`);
  }

  if (sub === 'status' || sub === undefined) {
    const status = await tickStatus(store, now());
    out(status, () =>
      [
        `Modelo editorial: ${status.editorialModel ? 'activo' : 'inactivo (falta la carga inicial)'}`,
        `Tick: ${status.enabled ? 'habilitado' : 'deshabilitado'}${status.config ? ` (${status.config.at}, ${status.config.reason})` : ''}`,
        `Candado: ${status.locked ? 'tomado' : 'libre'}`,
        status.lastRun
          ? `Último tick: ${status.lastRun.status} (${status.lastRun.finishedAt}): ${status.lastRun.steps.map((s) => `${s.name}=${s.status}`).join(', ') || 'sin pasos'}`
          : 'Último tick: ninguno',
      ].join('\n'),
    );
    return 0;
  }
  if (sub === 'enable' || sub === 'disable') {
    const result = await setTickEnabled(store, sub === 'enable', {
      reason: reason(),
      now,
      write: values.write,
    });
    out(result, () => {
      const state = sub === 'enable' ? 'habilitado' : 'deshabilitado';
      if (!result.changed) return `El tick ya estaba ${state}.`;
      if (!result.written)
        return `Dry-run: el tick quedaría ${state}. Agregar --write para guardarlo.`;
      return sub === 'enable'
        ? 'Tick habilitado. Solo corre si además el Scheduler tracks365-editorial-tick está activo.'
        : 'Tick deshabilitado: las próximas ejecuciones no escriben nada.';
    });
    return 0;
  }
  throw new OperationsUsageError(`Orden desconocida: tick ${sub}`);
}

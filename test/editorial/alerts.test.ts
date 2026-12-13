import { describe, expect, it, vi } from 'vitest';
import {
  ALERT_PARTITION,
  createAlertService,
  type AlertInput,
  type AlertNotifier,
  type AlertMessage,
} from '../../src/editorial/alerts.ts';
import { EditorialConflictError, InMemoryEditorialStore } from '../../src/editorial/store.ts';

const HOUR = 3_600_000;
const START = Date.parse('2027-01-05T13:00:00Z');

function clock() {
  let t = START;
  return {
    now: () => new Date(t),
    advance: (ms: number) => {
      t += ms;
    },
  };
}

function recorder(failures = 0) {
  const sent: AlertMessage[] = [];
  let remaining = failures;
  const notifier: AlertNotifier = {
    publish(message) {
      if (remaining > 0) {
        remaining -= 1;
        return Promise.reject(Object.assign(new Error('boom'), { name: 'InternalErrorException' }));
      }
      sent.push(message);
      return Promise.resolve();
    },
  };
  return { sent, notifier };
}

const gap = (date: string, extra: Partial<AlertInput> = {}): AlertInput => ({
  kind: 'schedule-gap',
  key: `schedule-gap#${date}`,
  level: 'decision',
  summary: `La fecha ${date} no tiene canción programada`,
  date,
  ...extra,
});

function setup() {
  const store = new InMemoryEditorialStore();
  const time = clock();
  const alerts = createAlertService({ store, now: time.now });
  return { store, time, alerts };
}

describe('identidad y deduplicación', () => {
  it('abre una incidencia nueva con aviso pendiente', async () => {
    const { alerts, store } = setup();
    const { alert, change } = await alerts.raise(gap('2027-01-09'));
    expect(change).toBe('opened');
    expect(alert).toMatchObject({
      key: 'schedule-gap#2027-01-09',
      status: 'open',
      level: 'decision',
      openedAt: '2027-01-05T13:00:00.000Z',
      notification: { pending: true, count: 0, attempts: 0 },
    });
    const saved = await store.get(ALERT_PARTITION, 'schedule-gap#2027-01-09');
    expect(saved?.version).toBe(1);
  });

  it('AL-1: la misma incidencia en varios ticks no escribe ni reavisa', async () => {
    const { alerts, store, time } = setup();
    const { sent, notifier } = recorder();
    await alerts.raise(gap('2027-01-09'));
    await alerts.flush(notifier);
    for (let tick = 0; tick < 10; tick += 1) {
      time.advance(HOUR);
      const { change } = await alerts.raise(gap('2027-01-09'));
      expect(change).toBe('unchanged');
      await alerts.flush(notifier);
    }
    expect(sent).toHaveLength(1);
    expect((await store.get(ALERT_PARTITION, 'schedule-gap#2027-01-09'))?.version).toBe(3);
  });

  it('un cambio de detalle se guarda sin reavisar; un cambio de nivel o resumen reavisa', async () => {
    const { alerts } = setup();
    const { sent, notifier } = recorder();
    await alerts.raise(gap('2027-01-09', { detail: { candidates: 3 } }));
    await alerts.flush(notifier);
    const detail = await alerts.raise(gap('2027-01-09', { detail: { candidates: 2 } }));
    expect(detail.change).toBe('updated');
    expect(detail.alert.notification.pending).toBe(false);
    const escalated = await alerts.raise(gap('2027-01-09', { level: 'critical' }));
    expect(escalated.alert.notification.pending).toBe(true);
    await alerts.flush(notifier);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.subject).toContain('crítico');
  });

  it('resuelve y reabre la misma identidad', async () => {
    const { alerts, time } = setup();
    const { sent, notifier } = recorder();
    await alerts.raise(gap('2027-01-09'));
    await alerts.flush(notifier);
    time.advance(HOUR);
    expect((await alerts.resolve('schedule-gap#2027-01-09', 'asignada')).change).toBe('resolved');
    expect((await alerts.resolve('schedule-gap#2027-01-09', 'otra vez')).change).toBe('unchanged');
    expect((await alerts.resolve('schedule-gap#2027-01-10', 'nada')).change).toBe('missing');
    expect(await alerts.list()).toEqual([]);
    time.advance(HOUR);
    const reopened = await alerts.raise(gap('2027-01-09'));
    expect(reopened.change).toBe('reopened');
    expect(reopened.alert).toMatchObject({ status: 'open', reopenCount: 1 });
    expect(reopened.alert.resolvedAt).toBeUndefined();
    await alerts.flush(notifier);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toContain('reabierta');
  });

  it('dos procesos que abren la misma incidencia a la vez dejan una sola', async () => {
    const { alerts, store } = setup();
    const results = await Promise.all([
      alerts.raise(gap('2027-01-09')),
      alerts.raise(gap('2027-01-09')),
    ]);
    expect(results.map((r) => r.change).sort()).toEqual(['opened', 'unchanged']);
    expect(await store.list(ALERT_PARTITION)).toHaveLength(1);
  });

  it('reintenta ante un conflicto de versión y propaga otros errores', async () => {
    const store = new InMemoryEditorialStore();
    let conflicts = 1;
    const flaky = {
      get: store.get.bind(store),
      list: store.list.bind(store),
      async transact(writes: Parameters<typeof store.transact>[0]) {
        if (conflicts-- > 0) throw new EditorialConflictError('carrera');
        return store.transact(writes);
      },
    };
    const alerts = createAlertService({ store: flaky, now: clock().now });
    expect((await alerts.raise(gap('2027-01-09'))).change).toBe('opened');
    const broken = createAlertService({
      store: { ...flaky, transact: () => Promise.reject(new Error('red')) },
      now: clock().now,
    });
    await expect(broken.raise(gap('2027-01-10'))).rejects.toThrow('red');
  });
});

describe('validación', () => {
  it.each([
    ['clave vacía', { key: '' }],
    ['clave con espacios', { key: 'schedule gap' }],
    ['clave de otro tipo', { key: 'bank-short#current' }],
    ['nivel inexistente', { level: 'urgent' }],
    ['resumen vacío', { summary: '  ' }],
    ['resumen multilínea', { summary: 'a\nb' }],
    ['resumen largo', { summary: 'x'.repeat(301) }],
    ['fecha inválida', { date: '2027-02-30' }],
    ['detalle con objeto', { detail: { nested: {} } }],
  ])('rechaza %s', async (_name, patch) => {
    const { alerts } = setup();
    await expect(alerts.raise({ ...gap('2027-01-09'), ...(patch as object) })).rejects.toThrow(
      /aviso/i,
    );
  });

  it('rechaza un tipo desconocido', async () => {
    const { alerts } = setup();
    await expect(
      alerts.raise({ ...gap('2027-01-09'), kind: 'nope' as AlertInput['kind'], key: 'nope#1' }),
    ).rejects.toThrow(/aviso/i);
  });
});

describe('sync por tipo', () => {
  it('abre las de la lista y resuelve solo las abiertas de ese tipo dentro del alcance', async () => {
    const { alerts } = setup();
    await alerts.raise(gap('2027-01-09'));
    await alerts.raise(gap('2027-01-20'));
    await alerts.raise({
      kind: 'bank-short',
      key: 'bank-short',
      level: 'decision',
      summary: 'Faltan reservas',
    });
    const result = await alerts.sync('schedule-gap', [gap('2027-01-11')], {
      within: (key) => key <= 'schedule-gap#2027-01-15',
    });
    expect(result).toEqual({ opened: 1, updated: 0, reopened: 0, resolved: 1, unchanged: 0 });
    expect((await alerts.list()).map((a) => a.key)).toEqual([
      'bank-short',
      'schedule-gap#2027-01-11',
      'schedule-gap#2027-01-20',
    ]);
  });

  it('rechaza entradas de otro tipo', async () => {
    const { alerts } = setup();
    await expect(alerts.sync('bank-short', [gap('2027-01-09')])).rejects.toThrow(/aviso/i);
  });
});

describe('lista', () => {
  it('ordena por gravedad y antigüedad, y filtra por nivel y estado', async () => {
    const { alerts, time } = setup();
    await alerts.raise(gap('2027-01-09'));
    time.advance(HOUR);
    await alerts.raise({
      kind: 'job-failed',
      key: 'job-failed#close',
      level: 'critical',
      summary: 'Falló el cierre',
    });
    await alerts.raise({
      kind: 'contingency-applied',
      key: 'contingency-applied#2027-01-07',
      level: 'operational',
      summary: 'Contingencia en 2027-01-07',
      date: '2027-01-07',
    });
    await alerts.resolve('contingency-applied#2027-01-07', 'vista');
    expect((await alerts.list()).map((a) => a.level)).toEqual(['critical', 'decision']);
    expect((await alerts.list({ level: 'decision' })).map((a) => a.key)).toEqual([
      'schedule-gap#2027-01-09',
    ]);
    expect((await alerts.list({ status: 'resolved' })).map((a) => a.key)).toEqual([
      'contingency-applied#2027-01-07',
    ]);
    expect(await alerts.list({ status: 'all' })).toHaveLength(3);
    expect(await alerts.get('job-failed#close')).toMatchObject({ level: 'critical' });
    expect(await alerts.get('job-failed#nada')).toBeNull();
  });
});

describe('avisos por SNS', () => {
  it('agrupa en un solo mensaje lo pendiente del tick, con asunto corto y sin saltos', async () => {
    const { alerts } = setup();
    const { sent, notifier } = recorder();
    await alerts.raise(gap('2027-01-09'));
    await alerts.raise({
      kind: 'contingency-applied',
      key: 'contingency-applied#2027-01-07',
      level: 'operational',
      summary: 'Contingencia en 2027-01-07',
    });
    const result = await alerts.flush(notifier);
    expect(result).toEqual({ status: 'sent', alerts: 2 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject.length).toBeLessThanOrEqual(100);
    expect(sent[0]!.subject).not.toMatch(/[\r\n]/);
    expect(sent[0]!.body).toContain('schedule-gap#2027-01-09');
    expect(sent[0]!.body).toContain('editorial.ts alerts');
    expect(await alerts.flush(notifier)).toEqual({ status: 'idle', alerts: 0 });
  });

  it('recordatorios: operativo nunca, requiere decisión cada 3 días, crítico diario', async () => {
    const { alerts, time } = setup();
    const { sent, notifier } = recorder();
    await alerts.raise(gap('2027-01-09'));
    await alerts.raise({
      kind: 'job-failed',
      key: 'job-failed#bank',
      level: 'critical',
      summary: 'Falló el banco',
    });
    await alerts.raise({
      kind: 'contingency-applied',
      key: 'contingency-applied#2027-01-07',
      level: 'operational',
      summary: 'Contingencia en 2027-01-07',
    });
    await alerts.flush(notifier);
    time.advance(23 * HOUR);
    await alerts.flush(notifier);
    expect(sent).toHaveLength(1);
    time.advance(HOUR);
    await alerts.flush(notifier);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toContain('job-failed#bank');
    expect(sent[1]!.body).not.toContain('schedule-gap');
    expect(sent[1]!.body).toContain('recordatorio');
    time.advance(48 * HOUR);
    await alerts.flush(notifier);
    expect(sent).toHaveLength(3);
    expect(sent[2]!.body).toContain('schedule-gap#2027-01-09');
    expect(sent[2]!.body).not.toContain('contingency-applied');
  });

  it('un fallo de SNS no pierde la incidencia: queda pendiente con el error y se reintenta', async () => {
    const { alerts } = setup();
    const { sent, notifier } = recorder(1);
    await alerts.raise(gap('2027-01-09'));
    const failed = await alerts.flush(notifier);
    expect(failed).toEqual({ status: 'failed', alerts: 1, error: 'InternalErrorException' });
    const alert = await alerts.get('schedule-gap#2027-01-09');
    expect(alert).toMatchObject({
      status: 'open',
      notification: { pending: true, attempts: 1, lastError: 'InternalErrorException' },
    });
    expect(await alerts.flush(notifier)).toEqual({ status: 'sent', alerts: 1 });
    expect(sent).toHaveLength(1);
    expect(await alerts.get('schedule-gap#2027-01-09')).toMatchObject({
      notification: { pending: false, attempts: 0, count: 1 },
    });
  });

  it('agota un máximo de cinco intentos y conserva la incidencia para revisión', async () => {
    const { alerts, time } = setup();
    await alerts.raise(gap('2027-01-09'));
    const publish = vi.fn().mockRejectedValue(new Error('transitorio'));
    for (let i = 0; i < 5; i += 1) {
      expect((await alerts.flush({ publish })).status).toBe('failed');
      time.advance(HOUR);
    }
    expect(await alerts.flush({ publish })).toEqual({ status: 'idle', alerts: 0 });
    expect(publish).toHaveBeenCalledTimes(5);
    expect(await alerts.get('schedule-gap#2027-01-09')).toMatchObject({
      status: 'open',
      notification: { pending: true, attempts: 5, exhausted: true },
    });
  });

  it('registra el intento antes de publicar y recupera una entrega de resultado ambiguo', async () => {
    const { alerts, time, store } = setup();
    await alerts.raise(gap('2027-01-09'));
    const transact = store.transact.bind(store);
    let failed = false;
    const publish = vi.fn().mockImplementationOnce(async () => {
      expect(await alerts.get('schedule-gap#2027-01-09')).toMatchObject({
        notification: { pending: true, attempts: 1, inFlight: { id: expect.any(String) } },
      });
      store.transact = (writes) => {
        if (!failed) {
          failed = true;
          return Promise.reject(new Error('desconexión posterior a SNS'));
        }
        return transact(writes);
      };
    });
    await expect(alerts.flush({ publish })).rejects.toThrow('desconexión posterior a SNS');
    expect(await alerts.flush({ publish })).toEqual({ status: 'idle', alerts: 0 });
    time.advance(HOUR);
    expect(await alerts.flush({ publish })).toEqual({ status: 'sent', alerts: 1 });
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('si la incidencia cambia mientras se avisaba, el cambio queda pendiente', async () => {
    const { alerts, store } = setup();
    await alerts.raise(gap('2027-01-09'));
    const notifier: AlertNotifier = {
      async publish() {
        await createAlertService({ store, now: clock().now }).raise(
          gap('2027-01-09', { level: 'critical' }),
        );
      },
    };
    await alerts.flush(notifier);
    expect(await alerts.get('schedule-gap#2027-01-09')).toMatchObject({
      level: 'critical',
      notification: { pending: true },
    });
  });

  it('no avisa lo resuelto y acota el cuerpo', async () => {
    const { alerts } = setup();
    const { sent, notifier } = recorder();
    for (let n = 1; n <= 80; n += 1) {
      await alerts.raise({
        kind: 'review-due',
        key: `review-due#ent_${n}`,
        level: 'decision',
        summary: `La entrada ent_${n} sigue pendiente de revisión ${'·'.repeat(250)}`,
      });
    }
    await alerts.raise(gap('2027-03-01'));
    await alerts.resolve('schedule-gap#2027-03-01', 'ok');
    await alerts.flush(notifier);
    expect(sent[0]!.body).not.toContain('2027-03-01');
    expect(sent[0]!.body).toContain('y 40 más');
    expect(Buffer.byteLength(sent[0]!.body)).toBeLessThan(64 * 1024);
  });
});

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SNSClient } from '@aws-sdk/client-sns';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createAlertService } from '../editorial/alerts.ts';
import { DynamoEditorialStore } from '../editorial/dynamo-store.ts';
import { createSnsNotifier } from '../editorial/sns-notifier.ts';
import type { EditorialStore } from '../editorial/store.ts';
import type { EditorialTickStep, TickDependencies } from '../editorial/tick.ts';
import { createTimeBudget } from '../shared/time-budget.ts';

/** Reserva al final de la invocación para enviar avisos y guardar el resultado del tick. */
export const TICK_RESERVE_MS = 30_000;
/** Mayor que el timeout de la Lambda (300 s): el candado nunca vence con el tick vivo. */
export const TICK_LOCK_TTL_MS = 6 * 60_000;

export interface EditorialStepsInput {
  env: NodeJS.ProcessEnv;
  store: EditorialStore;
  dynamo: DynamoDBDocumentClient;
  tableName: string;
}

/**
 * Pasos del tick. Los aportan los casos de uso del cierre, la revalidación, la contingencia
 * (hilo 2), la disponibilidad y el banco (hilo 3); sin pasos, el tick solo envía los avisos.
 */
export function editorialSteps(input: EditorialStepsInput): EditorialTickStep[] {
  void input;
  return [];
}

export function createEditorialTickDependencies(
  env: NodeJS.ProcessEnv,
  { remainingMs }: { remainingMs: () => number },
  log: NonNullable<TickDependencies['log']>,
): TickDependencies {
  const tableName = env.TRACKS_TABLE_NAME;
  const topicArn = env.ALERTS_TOPIC_ARN;
  if (!tableName || !topicArn) throw new Error('Missing editorial tick configuration');
  const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({ region: env.AWS_REGION }));
  const store = new DynamoEditorialStore(dynamo, tableName);
  const deadlineMs = Date.now() + remainingMs();
  return {
    store,
    alerts: createAlertService({ store }),
    notifier: createSnsNotifier(new SNSClient({ region: env.AWS_REGION }), topicArn),
    steps: editorialSteps({ env, store, dynamo, tableName }),
    budget: createTimeBudget({ deadlineMs, reserveMs: TICK_RESERVE_MS }),
    lockTtlMs: TICK_LOCK_TTL_MS,
    log,
  };
}

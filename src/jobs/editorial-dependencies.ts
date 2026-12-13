import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SNSClient } from '@aws-sdk/client-sns';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoCatalogRepository } from '../catalog/dynamo-repository.ts';
import {
  PARAMETER_KEYS,
  readParameters,
  SsmParameterStore,
  type ParameterStore,
} from '../config/parameters.ts';
import { createAvailabilityStep, createBankStep } from '../editorial/bank-steps.ts';
import { createAlertService } from '../editorial/alerts.ts';
import { createContingency } from '../editorial/contingency.ts';
import {
  createCloseStep,
  createContingencyStep,
  createRevalidateStep,
} from '../editorial/editorial-steps.ts';
import { DynamoEditorialStore } from '../editorial/dynamo-store.ts';
import { createReserveStep, createReverifyStep } from '../editorial/ephemeris-steps.ts';
import { createCollectStep } from '../ephemeris/collect/step.ts';
import { recheckEphemeris } from '../ephemeris/collect/recheck.ts';
import { createCollectorSourcePool } from '../ephemeris/collect/sources.ts';
import { createEphemerisService } from '../ephemeris/service.ts';
import type { CollectorSources } from '../ephemeris/collect/probe.ts';
import { createSnsNotifier } from '../editorial/sns-notifier.ts';
import { createEditorialService } from '../editorial/service.ts';
import type { EditorialStore } from '../editorial/store.ts';
import type { EditorialTickStep, TickDependencies } from '../editorial/tick.ts';
import { createTimeBudget, type TimeBudget } from '../shared/time-budget.ts';
import { createClientCredentialsProvider, type AccessTokenProvider } from '../spotify/auth.ts';
import { createSpotifyAvailabilityProbe } from '../spotify/availability-probe.ts';

/** Reserva al final de la invocación para enviar avisos y guardar el resultado del tick. */
export const TICK_RESERVE_MS = 30_000;
/** Mayor que el timeout de la Lambda (300 s): el candado nunca vence con el tick vivo. */
export const TICK_LOCK_TTL_MS = 6 * 60_000;

const CREDENTIALS_TIMEOUT_MS = 5_000;

export interface EditorialStepsInput {
  env: NodeJS.ProcessEnv;
  store: EditorialStore;
  dynamo: DynamoDBDocumentClient;
  tableName: string;
  /** Credenciales de Spotify (Client Credentials) solo para el paso de disponibilidad. */
  spotifyTokens: AccessTokenProvider;
  /**
   * Fuentes de efemérides (MusicBrainz y Wikidata) que dejan de pedir en el plazo dado. Todas
   * las de un tick deben compartir la cola por host (ver `createCollectorSourcePool`).
   */
  ephemerisSources?: (deadlineMs: number) => CollectorSources;
}

/**
 * Lee client-id y client-secret de Parameter Store recién en el primer pedido de token: un tick
 * sin comprobaciones pendientes no toca SSM ni Spotify. Si la lectura falla, el próximo pedido
 * vuelve a intentarla (la sonda lo toma como no concluyente).
 */
export function lazySpotifyTokens({
  parameters,
  prefix,
  create = createClientCredentialsProvider,
}: {
  parameters: ParameterStore;
  prefix: string;
  create?: typeof createClientCredentialsProvider;
}): AccessTokenProvider {
  let provider: Promise<AccessTokenProvider> | undefined;
  const load = async (budget: TimeBudget | undefined) => {
    budget?.ensure(CREDENTIALS_TIMEOUT_MS, 'Spotify credential lookup');
    const values = await readParameters(
      parameters,
      prefix,
      [PARAMETER_KEYS.spotifyClientId, PARAMETER_KEYS.spotifyClientSecret],
      AbortSignal.timeout(CREDENTIALS_TIMEOUT_MS),
    );
    return create({
      clientId: values.require(PARAMETER_KEYS.spotifyClientId),
      clientSecret: values.require(PARAMETER_KEYS.spotifyClientSecret),
    });
  };
  return {
    async getAccessToken(options) {
      provider ??= load(options?.budget).catch((error: unknown) => {
        provider = undefined;
        throw error;
      });
      return (await provider).getAccessToken(options);
    },
  };
}

/**
 * Pasos del tick. Los aportan los casos de uso del cierre, la revalidación, la contingencia
 * (hilo 2), la disponibilidad y el banco (hilo 3), y la reverificación, las reservas y la
 * recopilación de efemérides (sesión 08); sin pasos, el tick solo envía los avisos. Las fuentes
 * de efemérides se identifican con `DAYWAVE_CONTACT`: sin esa variable, la reverificación y la
 * recopilación no consultan nada (cada chequeo queda como no disponible).
 */
export function editorialSteps({
  env,
  store,
  dynamo,
  tableName,
  spotifyTokens,
  ephemerisSources,
}: EditorialStepsInput): EditorialTickStep[] {
  const catalog = new DynamoCatalogRepository(dynamo, tableName);
  const service = createEditorialService({ store, catalog });
  const contingency = createContingency({ store, service, catalog, now: () => new Date() });
  const ephemerides = createEphemerisService({ store, catalog });
  const contact = env.DAYWAVE_CONTACT?.trim();
  // Un solo cliente por tick: cada chequeo y la recopilación tienen su plazo, pero comparten la
  // cola por host, así que nunca se piden dos cosas a MusicBrainz más seguido de lo permitido.
  const pool = contact ? createCollectorSourcePool(contact) : undefined;
  const sourcesUntil =
    ephemerisSources ?? (pool ? (deadlineMs: number) => pool.until(deadlineMs) : undefined);
  const steps: EditorialTickStep[] = [
    createReverifyStep({
      store,
      service,
      repository: ephemerides.repository,
      ephemerides,
      recheck: async (eph, { deadline }) =>
        sourcesUntil
          ? recheckEphemeris(eph, { catalog, sources: sourcesUntil(deadline) })
          : { outcome: 'unavailable', detail: 'no-contact' },
    }),
    createCloseStep({ store, contingency }),
    createRevalidateStep({ store, service }),
    createContingencyStep({ store, contingency }),
    createAvailabilityStep({
      store,
      probe: createSpotifyAvailabilityProbe({ tokens: spotifyTokens }),
      now: () => new Date(),
    }),
    createBankStep({ store, catalog }),
    createReserveStep({ store, service, repository: ephemerides.repository }),
  ];
  if (sourcesUntil) {
    steps.push({
      name: 'collect',
      run: createCollectStep({
        store,
        catalog,
        listEphemerides: () => ephemerides.repository.listAll(),
        ingest: (observations, command) => ephemerides.ingest(observations, command),
        sourcesUntil,
      }),
    });
  }
  return steps;
}

export function createEditorialTickDependencies(
  env: NodeJS.ProcessEnv,
  { remainingMs }: { remainingMs: () => number },
  log: NonNullable<TickDependencies['log']>,
): TickDependencies {
  const tableName = env.TRACKS_TABLE_NAME;
  const topicArn = env.ALERTS_TOPIC_ARN;
  const prefix = env.SSM_PARAMETER_PREFIX;
  if (!tableName || !topicArn || !prefix) throw new Error('Missing editorial tick configuration');
  const dynamo = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: env.AWS_REGION, maxAttempts: 1 }),
  );
  const store = new DynamoEditorialStore(dynamo, tableName);
  const deadlineMs = Date.now() + remainingMs();
  return {
    store,
    alerts: createAlertService({ store }),
    notifier: createSnsNotifier(
      new SNSClient({ region: env.AWS_REGION, maxAttempts: 1 }),
      topicArn,
    ),
    steps: editorialSteps({
      env,
      store,
      dynamo,
      tableName,
      spotifyTokens: lazySpotifyTokens({
        parameters: new SsmParameterStore(new SSMClient({ region: env.AWS_REGION })),
        prefix,
      }),
    }),
    budget: createTimeBudget({ deadlineMs, reserveMs: TICK_RESERVE_MS }),
    lockTtlMs: TICK_LOCK_TTL_MS,
    log,
  };
}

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
import { createBoundedResolver } from '../catalog/bounded-resolver.ts';
import { runAutopilot } from '../curator/autopilot.ts';
import { createOpenAiModel, DEFAULT_OPENAI_MODEL } from '../curator/openai-model.ts';
import type { CuratorModel } from '../curator/model.ts';
import type { EditorialStore } from '../editorial/store.ts';
import type { EditorialTickStep, TickDependencies } from '../editorial/tick.ts';
import { createTimeBudget, type TimeBudget } from '../shared/time-budget.ts';
import { createClientCredentialsProvider, type AccessTokenProvider } from '../spotify/auth.ts';
import type { PlaybackResolver } from '../links/playback.ts';
import { createSpotifyPlaybackResolver } from '../links/spotify-link-provider.ts';
import { DEFAULT_HTTP_POLICY } from '../shared/resilient-fetch.ts';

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
  /**
   * Credenciales de Spotify (Client Credentials) del rol editorial, solo para resolver bajo
   * demanda en los pasos de disponibilidad y contingencia.
   */
  spotifyTokens: AccessTokenProvider;
  /** Presupuesto de la invocación: cada solicitud a Spotify exige su margen. */
  budget?: TimeBudget;
  /** Resolvedor de reproducción; por defecto, el de Spotify con `spotifyTokens`. */
  resolver?: PlaybackResolver;
  /**
   * Fuentes de efemérides (MusicBrainz y Wikidata) que dejan de pedir en el plazo dado. Todas
   * las de un tick deben compartir la cola por host (ver `createCollectorSourcePool`).
   */
  ephemerisSources?: (deadlineMs: number) => CollectorSources;
  /** Modelo del curador autónomo; por defecto, OpenAI con la clave de Parameter Store. */
  curatorModel?: () => Promise<CuratorModel>;
}

/**
 * Lee client-id y client-secret de Parameter Store recién en el primer pedido de token: un tick
 * sin comprobaciones pendientes no toca SSM ni Spotify. Si la lectura falla, el próximo pedido
 * vuelve a intentarla (el resolvedor lo toma como una falla técnica).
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
 * Resolución bajo demanda para el tick, sin caché persistente: sin reintentos propios (un 429
 * corta la tanda y deja el bloqueo compartido) y con el presupuesto de tiempo de la invocación.
 */
export function spotifyPlaybackResolver(
  tokens: AccessTokenProvider,
  budget?: TimeBudget,
): PlaybackResolver {
  return createSpotifyPlaybackResolver({
    tokens,
    policy: { ...DEFAULT_HTTP_POLICY, maxRetries: 0 },
    ...(budget && { http: { budget } }),
  });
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
  budget,
  resolver = spotifyPlaybackResolver(spotifyTokens, budget),
  ephemerisSources,
  curatorModel,
}: EditorialStepsInput): EditorialTickStep[] {
  const catalog = new DynamoCatalogRepository(dynamo, tableName);
  const service = createEditorialService({ store, catalog });
  const contingency = createContingency({
    store,
    service,
    catalog,
    resolver,
    now: () => new Date(),
    ...(budget && { budget }),
  });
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
    createAvailabilityStep({ store, catalog, resolver, now: () => new Date() }),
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
  if (contact) {
    const resolve = createBoundedResolver(contact);
    steps.push({
      name: 'curate',
      run: (ctx) =>
        runAutopilot(
          {
            store,
            catalog,
            ephemerides: ephemerides.repository,
            service,
            model: curatorModel ?? (() => openAiModel(env)),
            resolve,
            playback: resolver,
          },
          ctx,
        ),
    });
  }
  return steps;
}

/** Clave y modelo de OpenAI (los parámetros `openai/*`); el modelo tiene un valor por defecto. */
async function openAiModel(env: NodeJS.ProcessEnv): Promise<CuratorModel> {
  const prefix = env.SSM_PARAMETER_PREFIX ?? '';
  const values = await readParameters(
    new SsmParameterStore(new SSMClient({ region: env.AWS_REGION })),
    prefix,
    [PARAMETER_KEYS.openaiApiKey, PARAMETER_KEYS.openaiModel],
    AbortSignal.timeout(CREDENTIALS_TIMEOUT_MS),
  );
  return createOpenAiModel({
    apiKey: values.require(PARAMETER_KEYS.openaiApiKey),
    model: values.optional(PARAMETER_KEYS.openaiModel) ?? DEFAULT_OPENAI_MODEL,
  });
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
  const budget = createTimeBudget({ deadlineMs, reserveMs: TICK_RESERVE_MS });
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
      budget,
    }),
    budget,
    lockTtlMs: TICK_LOCK_TTL_MS,
    log,
  };
}

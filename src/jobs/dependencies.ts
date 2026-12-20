import { SSMClient } from '@aws-sdk/client-ssm';
import {
  PARAMETER_KEYS,
  readParameters,
  SsmParameterStore,
  type ParameterStore,
} from '../config/parameters.ts';
import { parseCriteriaWeights } from '../music-selection/criteria.ts';
import { createEditorialSelector } from '../music-selection/selector.ts';
import { createOpenAiProposer } from '../music-selection/proposer.ts';
import { createClientCredentialsProvider } from '../spotify/auth.ts';
import { createSpotifyClient } from '../spotify/client.ts';
import { createTrackRepository } from '../tracks/create-repository.ts';
import type { GenerateDailyTrackDependencies } from '../tracks/generate-daily-track.ts';

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Environment variable ${name} is required`);
  return value;
}

/**
 * Dependencias reales de la reposición del catálogo. Lee las credenciales de Parameter Store al
 * primer uso (no al importar el módulo) y quien llama las conserva mientras viva la instancia.
 */
export async function createCatalogDependencies(
  env: NodeJS.ProcessEnv,
  store: ParameterStore = new SsmParameterStore(new SSMClient({})),
): Promise<GenerateDailyTrackDependencies> {
  const prefix = requiredEnv(env, 'SSM_PARAMETER_PREFIX');
  const parameters = await readParameters(store, prefix, [
    PARAMETER_KEYS.spotifyClientId,
    PARAMETER_KEYS.spotifyClientSecret,
    PARAMETER_KEYS.openaiApiKey,
    PARAMETER_KEYS.openaiModel,
    PARAMETER_KEYS.criteriaWeights,
  ]);

  const repository = createTrackRepository(env, new Date());
  const spotify = createSpotifyClient({
    tokens: createClientCredentialsProvider({
      clientId: parameters.require(PARAMETER_KEYS.spotifyClientId),
      clientSecret: parameters.require(PARAMETER_KEYS.spotifyClientSecret),
    }),
  });
  const selector = createEditorialSelector({
    proposer: createOpenAiProposer({
      apiKey: parameters.require(PARAMETER_KEYS.openaiApiKey),
      model: parameters.require(PARAMETER_KEYS.openaiModel),
    }),
    spotify,
    repository,
    weights: parseCriteriaWeights(parameters.optional(PARAMETER_KEYS.criteriaWeights)),
  });
  return { repository, selector, spotify, now: () => new Date() };
}

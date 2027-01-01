import { createTrackRepository } from '../tracks/create-repository.ts';
import { createApiHandler } from './app.ts';
import { createCoverArtSourceFromEnv } from './cover-art-source.ts';
import { createExtraSource } from './extra-source.ts';
import { createPlaybackSourceFromEnv } from './playback-source.ts';

const extras = createExtraSource(process.env);
// Las credenciales de Spotify se leen en el primer pedido de reproducción, no al arrancar.
const playback = createPlaybackSourceFromEnv(process.env);
const coverArt = createCoverArtSourceFromEnv(process.env);

export const handler = createApiHandler({
  repository: createTrackRepository(process.env, new Date()),
  ...(extras && { extras }),
  ...(playback && { playback }),
  ...(coverArt && { coverArt }),
  now: () => new Date(),
});

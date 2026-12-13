import { createTrackRepository } from '../tracks/create-repository.ts';
import { createApiHandler } from './app.ts';
import { createExtraSource } from './extra-source.ts';

const extras = createExtraSource(process.env);

export const handler = createApiHandler({
  repository: createTrackRepository(process.env, new Date()),
  ...(extras && { extras }),
  now: () => new Date(),
});

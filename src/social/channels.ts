/** Configuración de canales habilitados y carga diferida de sus clientes. */
import { MissingParameterError } from '../config/parameters.ts';
import {
  isSocialChannel,
  SOCIAL_CHANNELS,
  SocialRequestError,
  type SocialChannel,
  type SocialChannelClient,
} from './types.ts';

/** `SOCIAL_CHANNELS`: lista separada por comas; vacía = ninguno. Orden fijo de publicación. */
export function parseSocialChannels(value: string | undefined): SocialChannel[] {
  const requested = (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  for (const item of requested) {
    if (!isSocialChannel(item)) throw new Error('Unknown social channel in SOCIAL_CHANNELS');
  }
  return SOCIAL_CHANNELS.filter((channel) => requested.includes(channel));
}

/**
 * Cliente que lee credenciales recién en su primer uso. Si la carga falla no se escribió nada:
 * una credencial faltante es `AUTH` y cualquier otro fallo `UNAVAILABLE` (el próximo uso reintenta).
 */
export function lazyChannelClient(
  channel: SocialChannel,
  load: () => Promise<SocialChannelClient>,
): SocialChannelClient {
  let loading: Promise<SocialChannelClient> | undefined;
  const get = async () => {
    loading ??= load();
    try {
      return await loading;
    } catch (error) {
      loading = undefined;
      throw new SocialRequestError(
        error instanceof MissingParameterError ? 'AUTH' : 'UNAVAILABLE',
        {
          beforeWrite: true,
        },
      );
    }
  };
  return {
    channel,
    check: async () => (await get()).check(),
    publish: async (post, options) => (await get()).publish(post, options),
    findPublished: async (permalink, since) => (await get()).findPublished(permalink, since),
  };
}

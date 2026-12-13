export interface StackConfig {
  /** Vacío = sin configuración CORS en API Gateway. Nunca incluye `*`. */
  corsAllowedOrigins: string[];
  /** Hora UTC de la reposición diaria del catálogo. */
  publishTime: { hour: number; minute: number };
  scheduleEnabled: boolean;
  /** Hora UTC de la sincronización de la playlist: nunca antes de las 12:00 (corte D+1). */
  playlistSyncTime: { hour: number; minute: number };
  /** Independiente de `scheduleEnabled`: cada proceso se habilita por separado. */
  playlistScheduleEnabled: boolean;
  xPostScheduleEnabled: boolean;
  /** Tick editorial (06b): solo se habilita con autorización expresa, después de la carga inicial. */
  editorialScheduleEnabled: boolean;
  /** Distribución en Meta (10): apagada hasta la autorización de Mati y la app de Meta aprobada. */
  socialScheduleEnabled: boolean;
  /** Canales de Meta que la Lambda social puede usar. Vacío = ninguno. X nunca entra acá. */
  socialChannels: SocialChannel[];
}

export const SOCIAL_CHANNELS = ['instagram', 'threads', 'facebook'] as const;
export type SocialChannel = (typeof SOCIAL_CHANNELS)[number];

type ContextReader = (key: string) => unknown;

const PUBLISH_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Prioridad: contexto de CDK (-c clave=valor), luego variable de entorno, luego default. */
export function resolveStackConfig(
  readContext: ContextReader,
  env: NodeJS.ProcessEnv,
): StackConfig {
  const read = (contextKey: string, envKey: string): string | undefined => {
    const value = readContext(contextKey) ?? env[envKey];
    return value === undefined || value === null ? undefined : String(value).trim();
  };

  return {
    corsAllowedOrigins: parseOrigins(read('corsAllowedOrigins', 'CORS_ALLOWED_ORIGINS')),
    publishTime: parsePublishTime(read('publishTimeUtc', 'PUBLISH_TIME_UTC') ?? '00:00'),
    scheduleEnabled: parseBoolean(read('scheduleEnabled', 'SCHEDULE_ENABLED') ?? 'false'),
    playlistSyncTime: parsePlaylistSyncTime(
      read('playlistSyncTimeUtc', 'PLAYLIST_SYNC_TIME_UTC') ?? '12:30',
    ),
    playlistScheduleEnabled: parseBoolean(
      read('playlistScheduleEnabled', 'PLAYLIST_SCHEDULE_ENABLED') ?? 'false',
    ),
    xPostScheduleEnabled: parseBoolean(
      read('xPostScheduleEnabled', 'X_POST_SCHEDULE_ENABLED') ?? 'false',
    ),
    editorialScheduleEnabled: parseBoolean(
      read('editorialScheduleEnabled', 'EDITORIAL_SCHEDULE_ENABLED') ?? 'false',
    ),
    socialScheduleEnabled: parseBoolean(
      read('socialScheduleEnabled', 'SOCIAL_SCHEDULE_ENABLED') ?? 'false',
    ),
    socialChannels: parseSocialChannels(read('socialChannels', 'SOCIAL_CHANNELS')),
  };
}

function parseOrigins(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  const origins = raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0)
    .map(validateOrigin);
  return [...new Set(origins)];
}

/** El despliegue es productivo: sin `*` y con https, salvo localhost para desarrollo. */
function validateOrigin(origin: string): string {
  const invalid = (reason: string) => new Error(`Invalid CORS origin "${origin}": ${reason}`);
  if (origin === '*') {
    throw invalid('wildcard is not allowed, list each origin explicitly');
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw invalid('use scheme://host[:port] without path or trailing slash');
  }
  if (url.origin !== origin) {
    throw invalid('use scheme://host[:port] without path or trailing slash');
  }
  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) {
    throw invalid('use https (http is only accepted for localhost)');
  }
  return origin;
}

function parsePublishTime(raw: string): StackConfig['publishTime'] {
  const match = PUBLISH_TIME_PATTERN.exec(raw);
  if (!match) {
    throw new Error(`Invalid publish time "${raw}": expected HH:mm in UTC (e.g. 00:05)`);
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/**
 * La playlist solo puede incorporar la canción de D a partir de las 12:00 UTC de D+1. Programar
 * antes sería inútil (no habría nada elegible) y engañoso, así que se rechaza al sintetizar.
 */
function parsePlaylistSyncTime(raw: string): StackConfig['playlistSyncTime'] {
  const match = PUBLISH_TIME_PATTERN.exec(raw);
  if (!match) {
    throw new Error(`Invalid playlist sync time "${raw}": expected HH:mm in UTC (e.g. 12:30)`);
  }
  const time = { hour: Number(match[1]), minute: Number(match[2]) };
  if (time.hour < 12) {
    throw new Error(
      `Invalid playlist sync time "${raw}": must be 12:00 UTC or later (end of day in UTC-12)`,
    );
  }
  return time;
}

function parseSocialChannels(raw: string | undefined): SocialChannel[] {
  const requested = (raw ?? '')
    .split(',')
    .map((channel) => channel.trim())
    .filter((channel) => channel.length > 0);
  for (const channel of requested) {
    if (!(SOCIAL_CHANNELS as readonly string[]).includes(channel)) {
      throw new Error(
        `Invalid social channel "${channel}": expected ${SOCIAL_CHANNELS.join(', ')}`,
      );
    }
  }
  return SOCIAL_CHANNELS.filter((channel) => requested.includes(channel));
}

function parseBoolean(raw: string): boolean {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`Invalid boolean "${raw}": expected true or false`);
}

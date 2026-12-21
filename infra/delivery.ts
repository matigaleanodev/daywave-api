/**
 * Modelo de entrega: cuenta, nombres fijos y permisos de cada rol.
 *
 * Ningún rol de aplicación ni de pipeline puede administrar IAM. Los roles de runtime y de
 * entrega los crea el stack de fundación (con sus boundaries de ejecución y entrega, un prerrequisito
 * externo); el stack de la API solo referencia sus ARN.
 */
export const ACCOUNT = '650387442642';
export const REGION = 'us-east-1';

export const GITHUB_OWNER_ID = '99203645';
export const GITHUB_REPOSITORY = 'matigaleanodev/daywave-api';
export const GITHUB_REPOSITORY_ID = '1466117945';
/** Prefijo del subject OIDC que GitHub emite hoy (coincide con `sub_claim_prefix` de la API de GitHub). */
export const GITHUB_SUBJECT_PREFIX = `repo:matigaleanodev@${GITHUB_OWNER_ID}/${GITHUB_REPOSITORY.split('/')[1]}@${GITHUB_REPOSITORY_ID}`;

// Los nombres de stack de CloudFormation no pueden empezar con un número: prefijo `tracks365`.
export const PREFIX = 'tracks365-';
export const STACK = 'tracks365-api';
export const FOUNDATION_STACK = 'tracks365-foundation';
/** Nombre de la API HTTP: lo usa el stack y la condición IAM `apigateway:Request/ApiName`. */
export const API_NAME = '365-tracks-api';
/**
 * API protegida, separada de la pública: su CORS (que es de toda la API en HTTP API) no la alcanza
 * y su throttle es propio. Todas sus rutas exigen SigV4 (autorización IAM).
 */
export const ADMIN_API_NAME = '365-tracks-admin-api';
export const BUCKET = `tracks365-assets-${ACCOUNT}-${REGION}`;
export const ASSET_PREFIX = `${STACK}/`;
export const TABLE_NAME = 'tracks365-tracks';
/**
 * Generador legado (Lambda y Scheduler diarios), ya retirado del stack de la API. La fundación
 * conserva su rol y los permisos para borrarlos hasta que la API desplegada ya no los tenga: un
 * cambio de fundación posterior los quita (ver DEPLOYMENT.md, «Retiro del generador legado»).
 */
export const RETIRED_DAILY_SCHEDULE_NAME = 'tracks365-daily-track';
export const RETIRED_GENERATE_FUNCTION = `${STACK}-generate`;
export const PLAYLIST_SCHEDULE_NAME = 'tracks365-playlist-sync';
export const X_POST_SCHEDULE_NAME = 'tracks365-x-post';
/** Tick horario de la Lambda editorial; se sintetiza siempre deshabilitado salvo autorización. */
export const EDITORIAL_SCHEDULE_NAME = 'tracks365-editorial-tick';
/** Distribución en Instagram, Threads y Facebook (sesión 10); se sintetiza siempre deshabilitado. */
export const SOCIAL_SCHEDULE_NAME = 'tracks365-social';
/**
 * Imágenes propias de Daywave para Meta. Instagram y Threads publican imágenes solo por URL: la
 * Lambda social sube el JPEG bajo `SOCIAL_IMAGE_PREFIX` y entrega a Meta una URL prefirmada de corta
 * duración. Privado; lo crea la fundación (como el bucket de assets) y no el stack de la API.
 */
export const SOCIAL_BUCKET = `tracks365-social-${ACCOUNT}-${REGION}`;
export const SOCIAL_IMAGE_PREFIX = 'social/';
export const META_APP_ID_PARAMETER = '/tracks365/meta/app-id';
/** Avisos operativos de la operación editorial (correo por suscripción confirmada a mano). */
export const ALERTS_TOPIC_NAME = 'tracks365-editorial-alerts';
/** Prefijo de las alarmas de CloudWatch del stack (las crea el stack de la API). */
export const ALARM_PREFIX = 'tracks365-api-';

export const FUNCTIONS = {
  http: `${STACK}-http`,
  playlist: `${STACK}-playlist`,
  xpost: `${STACK}-xpost`,
  admin: `${STACK}-admin`,
  editorial: `${STACK}-editorial`,
  social: `${STACK}-social`,
} as const;

/**
 * Parámetros de Parameter Store (se crean fuera de CloudFormation: son secretos). Los valores
 * nunca pasan por este repositorio; aquí solo viven sus nombres y qué función los lee.
 */
export const SSM_PREFIX = '/tracks365';
export const SSM_PARAMETERS = {
  spotifyClientId: `${SSM_PREFIX}/spotify/client-id`,
  spotifyClientSecret: `${SSM_PREFIX}/spotify/client-secret`,
  spotifyRefreshToken: `${SSM_PREFIX}/spotify/refresh-token`,
  /** SHA-256 del último refresh token sembrado desde GitHub (SecureString como el resto; no permite reconstruir el token). */
  spotifyRefreshTokenSeed: `${SSM_PREFIX}/spotify/refresh-token-seed-sha256`,
  // Solo los lee el rol retirado `generate`; ningún código los usa (ver RETIRED_GENERATE_FUNCTION).
  openaiApiKey: `${SSM_PREFIX}/openai/api-key`,
  openaiModel: `${SSM_PREFIX}/openai/model`,
  criteriaWeights: `${SSM_PREFIX}/selection/criteria-weights`,
} as const;

export const X_SSM_PARAMETERS = [
  'consumer-key',
  'consumer-secret',
  'access-token',
  'access-token-secret',
].map((name) => `${SSM_PREFIX}/x/${name}`);

/**
 * Credenciales de Meta (sesión 10). Facebook e Instagram usan el token de la página (Facebook Login
 * for Business); Threads tiene su propio token de 60 días, que la Lambda social renueva y reescribe.
 */
export const META_SSM_PARAMETERS = [
  ...['app-secret', 'page-id', 'page-access-token', 'instagram-user-id'].map(
    (name) => `${SSM_PREFIX}/meta/${name}`,
  ),
  ...['user-id', 'access-token'].map((name) => `${SSM_PREFIX}/threads/${name}`),
];
/** Tokens que la Lambda social renueva: el rol los reescribe y `secrets` guarda su huella de siembra. */
export const SOCIAL_ROTATING_PARAMETERS = [`${SSM_PREFIX}/threads/access-token`];

const parameterArn = (name: string) => `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${name}`;

/**
 * Roles que crea la fundación y que el stack de la API solo importa, agrupados por boundary. Cada
 * boundary es una política administrada de como mucho 6144 caracteres: con la distribución en Meta
 * (sesión 10) la de ejecución y la de entrega no entraban, así que la Lambda social tiene su propia
 * boundary (`distribution`) y el rol de CloudFormation del stack de la API también (`deploy`).
 */
const BOUNDARY_ROLES = {
  runtime: ['http', 'generate', 'playlist', 'scheduler', 'xpost', 'admin', 'editorial'],
  distribution: ['social', 'meta-secrets', 'social-operator', 'editorial-loader', 'spotify-purge'],
  delivery: ['prepare', 'execute', 'secrets'],
  deploy: ['cloudformation'],
} as const;
/** Grupos de roles de ejecución (los asume un servicio de AWS para correr código del proyecto). */
export const RUNTIME_BOUNDARY_GROUPS = ['runtime', 'distribution'] as const;
export const ROLE_NAMES = [
  ...BOUNDARY_ROLES.runtime,
  ...BOUNDARY_ROLES.distribution,
  ...BOUNDARY_ROLES.delivery,
  ...BOUNDARY_ROLES.deploy,
] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

/** Roles de la propia fundación: los crea el administrador, no el stack de fundación. */
export const FOUNDATION_ROLE_NAMES = ['foundation', 'foundation-cloudformation'] as const;

export const roleArn = (name: string) => `arn:aws:iam::${ACCOUNT}:role/${PREFIX}${name}`;
const LEGACY_CEILING = `arn:aws:iam::${ACCOUNT}:policy/${PREFIX}ceiling`;
export const BOUNDARY_NAMES = {
  runtime: `${PREFIX}runtime-ceiling`,
  distribution: `${PREFIX}distribution-ceiling`,
  delivery: `${PREFIX}delivery-ceiling`,
  deploy: `${PREFIX}deploy-ceiling`,
} as const;
export type BoundaryGroup = keyof typeof BOUNDARY_NAMES;
const boundaryArn = (group: BoundaryGroup) =>
  `arn:aws:iam::${ACCOUNT}:policy/${BOUNDARY_NAMES[group]}`;
export const BOUNDARY_GROUPS = Object.keys(BOUNDARY_NAMES) as BoundaryGroup[];

export const roleGroup = (name: RoleName): BoundaryGroup =>
  BOUNDARY_GROUPS.find((group) => (BOUNDARY_ROLES[group] as readonly string[]).includes(name))!;
export const roleBoundary = (name: RoleName) => boundaryArn(roleGroup(name));
export const OIDC_PROVIDER = `arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`;

/**
 * Entornos de GitHub; los workflows solo corren desde `main`. `plan` y `production` no llevan
 * revisores: la autorización del despliegue es el merge del release en `main`. `secrets` tampoco:
 * su único workflow es manual. `foundation` conserva revisores porque cambia roles IAM.
 */
export const ENVIRONMENTS = {
  plan: 'plan',
  production: 'production',
  foundation: 'foundation',
  secrets: 'secrets',
  /** Carga editorial por OIDC: lleva revisores obligatorios, porque escribe en producción. */
  editorialLoad: 'editorial-load',
};
/**
 * Insumos privados de la carga editorial (catálogo, programación, aceptaciones) y sus informes.
 * Viven en el bucket privado de la fundación, fuera del repositorio público y de los logs.
 */
export const LOAD_PREFIX = 'editorial-load/';

type Json = Record<string, unknown>;

const stackArn = (stack: string) => `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/${stack}/*`;
const assetArn = `arn:aws:s3:::${BUCKET}/${ASSET_PREFIX}*`;
const socialImagesArn = `arn:aws:s3:::${SOCIAL_BUCKET}/${SOCIAL_IMAGE_PREFIX}*`;
const tableArn = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLE_NAME}`;
export const alertsTopicArn = `arn:aws:sns:${REGION}:${ACCOUNT}:${ALERTS_TOPIC_NAME}`;
const scheduleArn = (name: string) =>
  `arn:aws:scheduler:${REGION}:${ACCOUNT}:schedule/default/${name}`;
const functionArn = (name: string) => `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${name}`;
const logGroupArn = (name: string) =>
  `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/${name}`;

export const allow = (Action: string[], Resource: string[], Condition?: Json): Json => ({
  Effect: 'Allow',
  Action,
  Resource,
  ...(Condition ? { Condition } : {}),
});

export const policy = (Statement: Json[]): Json => ({ Version: '2012-10-17', Statement });

export const serviceTrust = (service: string): Json =>
  policy([{ Effect: 'Allow', Principal: { Service: service }, Action: 'sts:AssumeRole' }]);

export const githubTrust = (environment: string): Json =>
  policy([
    {
      Effect: 'Allow',
      Principal: { Federated: OIDC_PROVIDER },
      Action: 'sts:AssumeRoleWithWebIdentity',
      Condition: {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          // Subject con owner e id de repositorio, y el nombre actual: un renombramiento lo cambia.
          'token.actions.githubusercontent.com:sub': `${GITHUB_SUBJECT_PREFIX}:environment:${environment}`,
        },
      },
    },
  ]);

const readStack = (stack: string) =>
  allow(
    [
      'cloudformation:DescribeStacks',
      'cloudformation:DescribeStackEvents',
      'cloudformation:DescribeStackResources',
      'cloudformation:ListStackResources',
      'cloudformation:DescribeChangeSet',
      'cloudformation:GetTemplate',
      'cloudformation:GetTemplateSummary',
    ],
    [stackArn(stack)],
  );

const lambdaLogs = (name: string) =>
  allow(['logs:CreateLogStream', 'logs:PutLogEvents'], [`${logGroupArn(name)}:*`]);

const leadingKeys = (...keys: string[]) => ({
  'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': keys },
  Null: { 'dynamodb:LeadingKeys': 'false' },
});

/** Como `leadingKeys`, con prefijos (`EVENT#*`): el historial lleva el año en la partición. */
const leadingKeysLike = (keys: readonly string[]) => ({
  'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [...keys] },
  Null: { 'dynamodb:LeadingKeys': 'false' },
});

/**
 * Efemérides (08): registro `EPH` (`MM-DD#<id>`) y guardián de identidad `EPHID` (`<id>`).
 * Las escriben el tick (recopilación y reverificación) y la API protegida (registro manual y
 * decisiones de Mati). Nunca las ve la Lambda pública.
 */
export const EPHEMERIS_PARTITIONS = ['EPH', 'EPHID'] as const;
/** Marcas por entidad consultada en la recopilación mensual: solo las escribe el tick. */
export const EPHEMERIS_SCAN_PARTITIONS = ['EPHSCAN'] as const;

/**
 * Particiones que escriben los casos de uso editoriales (src/editorial y la operación de la 06b).
 * Quedan fuera las de la playlist, el bot de X, el catálogo canónico y el curador.
 */
export const EDITORIAL_WRITE_PARTITIONS = [
  'TRACK',
  'DAY',
  'ENTRY',
  'CLAIM',
  'ARTIST',
  'VETO',
  'GUARD',
  'LINK',
  'REQ',
  'WORKREF',
  'CONFIG',
  'BANK',
  'ALERT',
  'JOB',
  'EVENT#*',
  // Efemérides (08): el tick las recopila cada mes y reverifica las usadas.
  ...EPHEMERIS_PARTITIONS,
  ...EPHEMERIS_SCAN_PARTITIONS,
] as const;
/** Lectura del catálogo canónico: se lee y se condiciona en las transacciones, no se escribe. */
export const CATALOG_READ_PARTITIONS = ['WORK', 'CATART', 'XREF'] as const;
/**
 * Extraordinarias: el tick las lee para D-1 y D-2 al asignar ordinarias, pero nunca las crea
 * (solo existen por pedido explícito de Mati en la API protegida, D-12).
 */
/** Estado anual de la playlist (`PLAYLIST`, `PLAYLIST#<año>`) y su candado. */
export const PLAYLIST_WRITE_PARTITIONS = ['PLAYLIST', 'PLAYLIST#*', 'PLAYLIST_LOCK'] as const;

export const EXTRA_READ_PARTITIONS = ['EXTRA'] as const;

/**
 * Limpieza de datos de Spotify guardados con la política anterior (`scripts/spotify-purge.ts`,
 * src/privacy/purge.ts): qué escritura hace en cada partición. Quita atributos de primer nivel de
 * las proyecciones y del estado de la playlist (UpdateItem), reescribe enlaces, órdenes e historial
 * con su forma propia (PutItem) y borra las reservas legadas con clave `id#…` (DeleteItem).
 */
export const SPOTIFY_PURGE_PARTITIONS = {
  update: ['TRACK', 'EXTRA', 'PLAYLIST', 'PLAYLIST#*'],
  put: ['LINK', 'REQ', 'EVENT#*'],
  delete: ['CLAIM', 'ARTIST'],
} as const;

/**
 * Distribución (sesión 10): un registro `DIST` por edición y canal. La Lambda social lee las
 * proyecciones públicas (ordinaria y extraordinaria) y su estado; nunca la planificación editorial.
 */
export const SOCIAL_WRITE_PARTITIONS = ['DIST'] as const;
export const SOCIAL_READ_PARTITIONS = ['TRACK', 'EXTRA', ...SOCIAL_WRITE_PARTITIONS] as const;

/**
 * Admin y editorial usan los mismos casos de uso. Las transacciones condicionales piden cada acción
 * por ítem (Put, Delete y ConditionCheck); no hay Scan ni UpdateItem.
 */
const editorialData = () => [
  allow(
    ['dynamodb:ConditionCheckItem', 'dynamodb:GetItem', 'dynamodb:Query'],
    [tableArn],
    leadingKeysLike([
      ...EDITORIAL_WRITE_PARTITIONS,
      ...CATALOG_READ_PARTITIONS,
      ...EXTRA_READ_PARTITIONS,
    ]),
  ),
  allow(
    ['dynamodb:DeleteItem', 'dynamodb:PutItem'],
    [tableArn],
    leadingKeysLike(EDITORIAL_WRITE_PARTITIONS),
  ),
];

const ADMIN_WRITE_PARTITIONS = [
  'TRACK',
  'DAY',
  'ENTRY',
  'CLAIM',
  'ARTIST',
  'VETO',
  'GUARD',
  'LINK',
  'REQ',
  'WORKREF',
  'BANK',
  'EVENT#*',
  // Extraordinarias (07): solo existen por pedido explícito de Mati (D-12); ningún job las crea.
  'EXTRA',
  // Catálogo canónico: alta, corrección y enriquecimiento pedidos por Mati (sin borrar).
  'WORK',
  'CATART',
  'XREF',
  // Efemérides (08): registro manual, verificación, rechazo, prioridad y corrección.
  ...EPHEMERIS_PARTITIONS,
] as const;

const adminData = () => [
  allow(
    ['dynamodb:ConditionCheckItem', 'dynamodb:GetItem', 'dynamodb:Query'],
    [tableArn],
    leadingKeysLike([...ADMIN_WRITE_PARTITIONS, 'CONFIG', 'ALERT', 'JOB']),
  ),
  allow(['dynamodb:PutItem'], [tableArn], leadingKeysLike(ADMIN_WRITE_PARTITIONS)),
  // EPH: corregir la fecha de una efeméride cambia su clave (borra y escribe en la transacción).
  allow(['dynamodb:DeleteItem'], [tableArn], leadingKeys('TRACK', 'CLAIM', 'EPH')),
];

/** Permisos de cada rol precreado. Cada uno es la unión mínima de lo que su función necesita. */
export function rolePolicies(): Record<RoleName, Json[]> {
  return {
    // La API pública solo lee las proyecciones (ordinaria y extraordinaria): propuestas, vetos,
    // motivos e historial quedan fuera de su alcance. Para la reproducción bajo demanda lee, de a
    // un ítem, la obra, el artista y el enlace propio (objeciones aceptadas), y las credenciales
    // de la app de Spotify (Client Credentials): nunca el refresh token ni OpenAI.
    http: [
      lambdaLogs(FUNCTIONS.http),
      allow(['dynamodb:GetItem', 'dynamodb:Query'], [tableArn], leadingKeys('TRACK', 'EXTRA')),
      allow(['dynamodb:GetItem'], [tableArn], leadingKeys('WORK', 'CATART', 'LINK')),
      allow(
        ['ssm:GetParameters'],
        [SSM_PARAMETERS.spotifyClientId, SSM_PARAMETERS.spotifyClientSecret].map(parameterArn),
      ),
    ],
    // Generador legado, retirado del stack de la API: sin función que lo use. Se conserva sin
    // cambios hasta el cambio de fundación que lo elimine (ver RETIRED_GENERATE_FUNCTION).
    generate: [
      lambdaLogs(RETIRED_GENERATE_FUNCTION),
      // Solo lectura: la vía antigua ya no puede escribir en la tabla (decisión de la 11b). Antes de la
      // carga editorial era la única escritura heredada; el Scheduler sigue apagado.
      allow(['dynamodb:ConditionCheckItem', 'dynamodb:GetItem', 'dynamodb:Query'], [tableArn]),
      allow(
        ['ssm:GetParameters'],
        [
          SSM_PARAMETERS.spotifyClientId,
          SSM_PARAMETERS.spotifyClientSecret,
          SSM_PARAMETERS.openaiApiKey,
          SSM_PARAMETERS.openaiModel,
          SSM_PARAMETERS.criteriaWeights,
        ].map(parameterArn),
      ),
    ],
    // Sincronización de la playlist: nunca ve las credenciales de OpenAI. Puede reescribir solo el
    // refresh token de Spotify, porque Spotify puede rotarlo al renovar el acceso.
    playlist: [
      lambdaLogs(FUNCTIONS.playlist),
      allow(['dynamodb:GetItem', 'dynamodb:Query'], [tableArn]),
      // Escribe solo su estado y su candado: nunca ediciones, extraordinarias ni el catálogo.
      allow(['dynamodb:PutItem'], [tableArn], leadingKeysLike(PLAYLIST_WRITE_PARTITIONS)),
      allow(
        ['ssm:GetParameters'],
        [
          SSM_PARAMETERS.spotifyClientId,
          SSM_PARAMETERS.spotifyClientSecret,
          SSM_PARAMETERS.spotifyRefreshToken,
        ].map(parameterArn),
      ),
      allow(['ssm:PutParameter'], [parameterArn(SSM_PARAMETERS.spotifyRefreshToken)]),
    ],
    xpost: [
      lambdaLogs(FUNCTIONS.xpost),
      allow(['dynamodb:GetItem'], [tableArn], leadingKeys('TRACK', 'xpost')),
      allow(['dynamodb:UpdateItem'], [tableArn], leadingKeys('xpost')),
      allow(['ssm:GetParameters'], X_SSM_PARAMETERS.map(parameterArn)),
    ],
    // Distribución en Meta: lee las ediciones visibles y su estado por canal, escribe solo `DIST`
    // (reserva condicional y resultado), sube sus imágenes y renueva el token de Threads.
    social: [
      lambdaLogs(FUNCTIONS.social),
      allow(
        ['dynamodb:GetItem', 'dynamodb:Query'],
        [tableArn],
        leadingKeys(...SOCIAL_READ_PARTITIONS),
      ),
      // DIST avanza solo con UpdateItem condicional (reserva, resultado, reconciliación).
      allow(['dynamodb:UpdateItem'], [tableArn], leadingKeys(...SOCIAL_WRITE_PARTITIONS)),
      allow(['ssm:GetParameters'], META_SSM_PARAMETERS.map(parameterArn)),
      // El token de Threads se lee con su fecha de modificación para saber si toca renovarlo.
      allow(['ssm:GetParameter', 'ssm:PutParameter'], SOCIAL_ROTATING_PARAMETERS.map(parameterArn)),
      allow(['s3:GetObject', 's3:PutObject'], [socialImagesArn]),
    ],
    // API protegida: casos de uso editoriales y del catálogo. Sin credenciales de terceros.
    admin: [lambdaLogs(FUNCTIONS.admin), ...adminData()],
    // Tick editorial: casos de uso, avisos por SNS, lectura de disponibilidad en Spotify con la
    // app (client credentials) y el curador autónomo: modelo de OpenAI, guía y precedentes de
    // lectura y alta de obras nuevas en el catálogo. No ve el refresh token de la playlist.
    editorial: [
      lambdaLogs(FUNCTIONS.editorial),
      ...editorialData(),
      allow(
        ['dynamodb:ConditionCheckItem', 'dynamodb:GetItem', 'dynamodb:Query'],
        [tableArn],
        leadingKeysLike(['GUIDE', 'PRECEDENT']),
      ),
      allow(['dynamodb:PutItem'], [tableArn], leadingKeysLike(['WORK', 'CATART', 'XREF'])),
      allow(['sns:Publish'], [alertsTopicArn]),
      allow(
        ['ssm:GetParameters'],
        [
          SSM_PARAMETERS.spotifyClientId,
          SSM_PARAMETERS.spotifyClientSecret,
          SSM_PARAMETERS.openaiApiKey,
          SSM_PARAMETERS.openaiModel,
        ].map(parameterArn),
      ),
    ],
    // El ensayo opera sobre la misma tabla y bucket, con claves DISTPRE e imágenes pre_.
    'social-operator': [
      allow(
        ['dynamodb:GetItem', 'dynamodb:Query'],
        [tableArn],
        leadingKeys('TRACK', 'EXTRA', 'DISTPRE'),
      ),
      allow(['dynamodb:UpdateItem'], [tableArn], leadingKeys('DISTPRE')),
      allow(
        ['s3:GetObject', 's3:PutObject'],
        [`arn:aws:s3:::${SOCIAL_BUCKET}/${SOCIAL_IMAGE_PREFIX}pre_*`],
      ),
      allow(['ssm:GetParameters'], META_SSM_PARAMETERS.map(parameterArn)),
      allow(
        ['ssm:GetParameter'],
        [META_APP_ID_PARAMETER, ...SOCIAL_ROTATING_PARAMETERS].map(parameterArn),
      ),
    ],
    // Carga editorial inicial: las mismas particiones que escriben los casos de uso, más la copia
    // del catálogo canónico (Put). Sin UpdateItem, Scan ni acceso a Parameter Store. El backup previo
    // a una escritura y los insumos privados (S3) son lo único que no es DynamoDB.
    'editorial-loader': [
      allow(
        ['dynamodb:ConditionCheckItem', 'dynamodb:GetItem', 'dynamodb:Query'],
        [tableArn],
        leadingKeysLike([
          ...EDITORIAL_WRITE_PARTITIONS,
          ...CATALOG_READ_PARTITIONS,
          ...EXTRA_READ_PARTITIONS,
        ]),
      ),
      allow(
        ['dynamodb:DeleteItem', 'dynamodb:PutItem'],
        [tableArn],
        leadingKeysLike(EDITORIAL_WRITE_PARTITIONS),
      ),
      allow(['dynamodb:PutItem'], [tableArn], leadingKeysLike(CATALOG_READ_PARTITIONS)),
      allow(['dynamodb:CreateBackup'], [tableArn]),
      allow(['dynamodb:DescribeBackup'], [`${tableArn}/backup/*`]),
      allow(['s3:GetObject', 's3:PutObject'], [`arn:aws:s3:::${BUCKET}/${LOAD_PREFIX}*`]),
    ],
    // Limpieza de datos de Spotify (cero persistencia), solo por `editorial-load` con revisores.
    // Rol temporal del estreno: se retira con un cambio de fundación posterior (DEPLOYMENT.md).
    // Scan recorre toda la tabla (ensayo y verificación); cada escritura es condicional y por
    // partición; GetItem relee tras un conflicto. Sin Parameter Store: solo el archivo de
    // identificaciones y los informes en el prefijo privado de la carga.
    'spotify-purge': [
      allow(['dynamodb:Scan'], [tableArn]),
      allow(
        ['dynamodb:GetItem'],
        [tableArn],
        leadingKeysLike([
          ...SPOTIFY_PURGE_PARTITIONS.update,
          ...SPOTIFY_PURGE_PARTITIONS.put,
          ...SPOTIFY_PURGE_PARTITIONS.delete,
        ]),
      ),
      allow(['dynamodb:UpdateItem'], [tableArn], leadingKeysLike(SPOTIFY_PURGE_PARTITIONS.update)),
      allow(['dynamodb:PutItem'], [tableArn], leadingKeysLike(SPOTIFY_PURGE_PARTITIONS.put)),
      allow(['dynamodb:DeleteItem'], [tableArn], leadingKeysLike(SPOTIFY_PURGE_PARTITIONS.delete)),
      allow(['dynamodb:CreateBackup'], [tableArn]),
      allow(['dynamodb:DescribeBackup'], [`${tableArn}/backup/*`]),
      allow(['s3:GetObject'], [`arn:aws:s3:::${BUCKET}/${LOAD_PREFIX}*/identificaciones.json`]),
      allow(['s3:PutObject'], [`arn:aws:s3:::${BUCKET}/${LOAD_PREFIX}*/informes/spotify-purge-*`]),
    ],
    'meta-secrets': [
      allow(
        ['ssm:GetParameters', 'ssm:PutParameter'],
        [
          ...META_SSM_PARAMETERS,
          META_APP_ID_PARAMETER,
          ...SOCIAL_ROTATING_PARAMETERS.map((name) => `${name}-seed-sha256`),
        ].map(parameterArn),
      ),
      allow(['ssm:GetParameterHistory'], SOCIAL_ROTATING_PARAMETERS.map(parameterArn)),
    ],
    // Sincroniza los parámetros exactos y respeta el refresh token de Spotify si ya rotó.
    secrets: [
      // Historial solo del refresh token: detecta un valor de la fuente que ya fue reemplazado.
      allow(['ssm:GetParameterHistory'], [SSM_PARAMETERS.spotifyRefreshToken].map(parameterArn)),
      allow(
        ['ssm:GetParameters', 'ssm:PutParameter'],
        [
          SSM_PARAMETERS.spotifyClientId,
          SSM_PARAMETERS.spotifyClientSecret,
          SSM_PARAMETERS.spotifyRefreshToken,
          SSM_PARAMETERS.spotifyRefreshTokenSeed,
          ...X_SSM_PARAMETERS,
        ].map(parameterArn),
      ),
    ],
    scheduler: [
      allow(
        ['lambda:InvokeFunction'],
        [
          functionArn(RETIRED_GENERATE_FUNCTION),
          functionArn(FUNCTIONS.playlist),
          functionArn(FUNCTIONS.xpost),
          functionArn(FUNCTIONS.editorial),
          functionArn(FUNCTIONS.social),
        ],
      ),
    ],
    prepare: [
      readStack(STACK),
      allow(['s3:GetObject', 's3:PutObject'], [assetArn]),
      allow(
        ['s3:ListBucket', 's3:GetBucketLocation', 's3:GetEncryptionConfiguration'],
        [`arn:aws:s3:::${BUCKET}`],
      ),
      allow(['cloudformation:CreateChangeSet'], [stackArn(STACK)], {
        StringEquals: { 'cloudformation:RoleArn': roleArn('cloudformation') },
        StringLike: { 'cloudformation:ChangeSetName': `${STACK}-*` },
      }),
      allow(['cloudformation:DeleteChangeSet'], [stackArn(STACK)]),
      allow(['iam:PassRole'], [roleArn('cloudformation')], {
        StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' },
      }),
    ],
    execute: [
      readStack(STACK),
      allow(['cloudformation:ExecuteChangeSet'], [stackArn(STACK)], {
        StringLike: {
          'cloudformation:ChangeSetName': [
            `arn:aws:cloudformation:${REGION}:${ACCOUNT}:changeSet/${STACK}-*/*`,
            `${STACK}-*`,
          ],
        },
      }),
    ],
    cloudformation: [
      allow(['s3:GetObject'], [assetArn]),
      allow(
        [
          'dynamodb:CreateTable',
          'dynamodb:DescribeTable',
          'dynamodb:UpdateTable',
          'dynamodb:DeleteTable',
          'dynamodb:PutResourcePolicy',
          'dynamodb:GetResourcePolicy',
          'dynamodb:DeleteResourcePolicy',
          'dynamodb:DescribeContinuousBackups',
          'dynamodb:UpdateContinuousBackups',
          'dynamodb:DescribeTimeToLive',
          'dynamodb:TagResource',
          'dynamodb:UntagResource',
          'dynamodb:ListTagsOfResource',
        ],
        [tableArn],
      ),
      allow(
        [
          'lambda:CreateFunction',
          'lambda:GetFunction',
          'lambda:GetFunctionConfiguration',
          'lambda:GetFunctionCodeSigningConfig',
          'lambda:GetFunctionRecursionConfig',
          'lambda:GetRuntimeManagementConfig',
          'lambda:UpdateFunctionCode',
          'lambda:UpdateFunctionConfiguration',
          'lambda:DeleteFunction',
          'lambda:AddPermission',
          'lambda:RemovePermission',
          'lambda:GetPolicy',
          'lambda:TagResource',
          'lambda:UntagResource',
          'lambda:ListTags',
        ],
        // Mismo criterio que los grupos de logs: solo las funciones con el prefijo del stack.
        [functionArn(`${STACK}-*`)],
      ),
      allow(
        [
          'lambda:PutFunctionEventInvokeConfig',
          'lambda:GetFunctionEventInvokeConfig',
          'lambda:UpdateFunctionEventInvokeConfig',
          'lambda:DeleteFunctionEventInvokeConfig',
        ],
        [functionArn(FUNCTIONS.editorial + ':$LATEST'), functionArn(FUNCTIONS.social + ':$LATEST')],
      ),
      allow(
        ['iam:PassRole'],
        ['http', 'generate', 'playlist', 'xpost', 'admin', 'editorial', 'social'].map(roleArn),
        {
          StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' },
        },
      ),
      allow(['iam:PassRole'], [roleArn('scheduler')], {
        StringEquals: { 'iam:PassedToService': 'scheduler.amazonaws.com' },
      }),
      allow(
        [
          'scheduler:CreateSchedule',
          'scheduler:GetSchedule',
          'scheduler:UpdateSchedule',
          'scheduler:DeleteSchedule',
        ],
        [
          RETIRED_DAILY_SCHEDULE_NAME,
          PLAYLIST_SCHEDULE_NAME,
          X_POST_SCHEDULE_NAME,
          EDITORIAL_SCHEDULE_NAME,
          SOCIAL_SCHEDULE_NAME,
        ].map(scheduleArn),
      ),
      allow(
        [
          'sns:CreateTopic',
          'sns:DeleteTopic',
          'sns:GetTopicAttributes',
          'sns:SetTopicAttributes',
          'sns:TagResource',
          'sns:UntagResource',
          'sns:ListTagsForResource',
          // El proveedor del registro de AWS::SNS::Topic las usa al crear y al leer el tópico.
          'sns:ListSubscriptionsByTopic',
          'sns:GetDataProtectionPolicy',
          'sns:PutDataProtectionPolicy',
        ],
        [alertsTopicArn],
      ),
      // Alarmas de las Lambdas de jobs; solo con el prefijo del stack.
      allow(
        [
          'cloudwatch:PutMetricAlarm',
          'cloudwatch:DeleteAlarms',
          'cloudwatch:DescribeAlarms',
          'cloudwatch:TagResource',
          'cloudwatch:UntagResource',
          'cloudwatch:ListTagsForResource',
        ],
        [`arn:aws:cloudwatch:${REGION}:${ACCOUNT}:alarm:${ALARM_PREFIX}*`],
      ),
      allow(
        [
          'logs:CreateLogGroup',
          'logs:DeleteLogGroup',
          'logs:PutRetentionPolicy',
          'logs:DeleteRetentionPolicy',
          'logs:TagResource',
          'logs:UntagResource',
          'logs:ListTagsForResource',
          'logs:GetDataProtectionPolicy',
        ],
        // Prefijo del stack en vez de dos ARN por función: cubre exactamente los grupos de las
        // Lambdas del stack (todas se llaman `tracks365-api-*`) y entra en la cuota del techo.
        [`${logGroupArn(`${STACK}-`)}*`],
      ),
      allow(['logs:DescribeLogGroups'], ['*'], {
        StringEquals: { 'aws:RequestedRegion': REGION },
      }),
      // Las APIs HTTP se crean con estos nombres fijos; el resto de acciones se limita a APIs HTTP.
      allow(['apigateway:POST'], [`arn:aws:apigateway:${REGION}::/apis`], {
        StringEquals: { 'apigateway:Request/ApiName': [API_NAME, ADMIN_API_NAME] },
      }),
      allow(
        [
          'apigateway:GET',
          'apigateway:POST',
          'apigateway:PATCH',
          'apigateway:PUT',
          'apigateway:DELETE',
          // El catálogo IAM de API Gateway define PATCH, POST y PUT para etiquetar; `TagResource` se conserva
          // sin evidencia de que sea necesario y debe revisarse con el primer despliegue real.
          'apigateway:TagResource',
        ],
        [`arn:aws:apigateway:${REGION}::/apis/*`],
      ),
    ],
  };
}

export const roleTrust = (name: RoleName): Json => {
  switch (name) {
    case 'http':
    case 'generate':
    case 'playlist':
    case 'xpost':
    case 'admin':
    case 'editorial':
    case 'social':
      return serviceTrust('lambda.amazonaws.com');
    case 'scheduler':
      return serviceTrust('scheduler.amazonaws.com');
    case 'cloudformation':
      return serviceTrust('cloudformation.amazonaws.com');
    case 'prepare':
      return githubTrust(ENVIRONMENTS.plan);
    case 'execute':
      return githubTrust(ENVIRONMENTS.production);
    case 'secrets':
    case 'meta-secrets':
      return githubTrust(ENVIRONMENTS.secrets);
    case 'social-operator':
      return githubTrust(ENVIRONMENTS.foundation);
    case 'editorial-loader':
    case 'spotify-purge':
      return githubTrust(ENVIRONMENTS.editorialLoad);
  }
};

/** Cuota de IAM para una política administrada, medida sin espacios. */
export const MANAGED_POLICY_MAX_CHARS = 6144;

type Grant = { Action: string[]; Resource: string[]; Condition?: Json };

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  );

/** Agrupa `items` por el conjunto ordenado de valores asociados a cada uno. */
const groupBySet = (pairs: [string, string][]): [string[], string[]][] => {
  const byItem = new Map<string, Set<string>>();
  for (const [item, value] of pairs) {
    byItem.set(item, (byItem.get(item) ?? new Set()).add(value));
  }
  const bySet = new Map<string, [string[], string[]]>();
  for (const [item, values] of byItem) {
    const sorted = [...values].sort();
    const key = sorted.join('\n');
    const entry = bySet.get(key) ?? [sorted, []];
    entry[1].push(item);
    bySet.set(key, entry);
  }
  return [...bySet.values()];
};

/**
 * Reescribe sentencias Allow con exactamente los mismos pares acción/recurso/condición, sin
 * comodines nuevos: por condición y servicio elige la agrupación más corta (por recurso o por acción).
 */
export function compactStatements(statements: Json[]): Json[] {
  const partitions = new Map<string, { condition?: Json; pairs: [string, string][] }>();
  for (const statement of statements as Grant[]) {
    for (const action of statement.Action) {
      const key = `${canonical(statement.Condition ?? null)} ${action.split(':')[0]}`;
      const partition = partitions.get(key) ?? { condition: statement.Condition, pairs: [] };
      for (const resource of statement.Resource) partition.pairs.push([action, resource]);
      partitions.set(key, partition);
    }
  }
  const size = (list: Json[]) => JSON.stringify(list).length;
  return [...partitions.values()].flatMap(({ condition, pairs }) => {
    const byResource = groupBySet(pairs.map(([a, r]) => [r, a])).map(([actions, resources]) =>
      allow(actions, resources, condition),
    );
    const byAction = groupBySet(pairs).map(([resources, actions]) =>
      allow([...actions].sort(), resources, condition),
    );
    return size(byResource) <= size(byAction) ? byResource : byAction;
  });
}

/** Techo de cada grupo: unión compactada de las políticas de sus roles. */
export function ceilingPolicy(group: BoundaryGroup): Json {
  const roles = rolePolicies();
  return policy(compactStatements(BOUNDARY_ROLES[group].flatMap((role) => roles[role])));
}

/** Rol que asume el workflow de fundación (entorno `foundation`): solo gestiona su change set. */
export function foundationPipelinePolicy(): Json {
  return policy([
    readStack(FOUNDATION_STACK),
    allow(['cloudformation:CreateChangeSet'], [stackArn(FOUNDATION_STACK)], {
      StringEquals: { 'cloudformation:RoleArn': roleArn('foundation-cloudformation') },
      StringLike: { 'cloudformation:ChangeSetName': `${FOUNDATION_STACK}-*` },
    }),
    allow(
      ['cloudformation:ExecuteChangeSet', 'cloudformation:DeleteChangeSet'],
      [stackArn(FOUNDATION_STACK)],
    ),
    allow(['iam:PassRole'], [roleArn('foundation-cloudformation')], {
      StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' },
    }),
  ]);
}

/** Roles que existían cuando había una única boundary (`tracks365-ceiling`). */
const LEGACY_BOUNDARY_ROLES = [
  'http',
  'generate',
  'playlist',
  'scheduler',
  'admin',
  'editorial',
  'cloudformation',
  'prepare',
  'execute',
  'secrets',
] as const satisfies readonly RoleName[];

/** Rol que usa CloudFormation para el stack de fundación: crea roles solo bajo la boundary. */
export function foundationCloudformationPolicy(allowLegacyRollback = false): Json {
  const roles = ROLE_NAMES.map(roleArn);
  return policy([
    ...BOUNDARY_GROUPS.map((group) =>
      allow(
        ['iam:CreateRole', 'iam:PutRolePermissionsBoundary'],
        BOUNDARY_ROLES[group].map(roleArn),
        {
          StringEquals: { 'iam:PermissionsBoundary': boundaryArn(group) },
        },
      ),
    ),
    // Solo la transición admite restaurar la boundary anterior a los roles preexistentes: la única
    // `tracks365-ceiling` y, desde la sesión 10, la de entrega para el rol de CloudFormation, que
    // pasa a la boundary `deploy`. Los roles nuevos (`social`) nacen con la suya.
    ...(allowLegacyRollback
      ? [
          allow(['iam:PutRolePermissionsBoundary'], LEGACY_BOUNDARY_ROLES.map(roleArn), {
            StringEquals: { 'iam:PermissionsBoundary': LEGACY_CEILING },
          }),
          allow(['iam:PutRolePermissionsBoundary'], [roleArn('cloudformation')], {
            StringEquals: { 'iam:PermissionsBoundary': boundaryArn('delivery') },
          }),
        ]
      : []),
    allow(
      [
        'iam:GetRole',
        'iam:DeleteRole',
        'iam:PutRolePolicy',
        'iam:GetRolePolicy',
        'iam:DeleteRolePolicy',
        'iam:ListRolePolicies',
        'iam:ListAttachedRolePolicies',
        'iam:UpdateAssumeRolePolicy',
        'iam:TagRole',
        'iam:UntagRole',
      ],
      roles,
    ),
    allow(
      [
        's3:CreateBucket',
        's3:DeleteBucket',
        's3:GetBucketPolicy',
        's3:PutBucketPolicy',
        's3:DeleteBucketPolicy',
        's3:GetBucketPublicAccessBlock',
        's3:PutBucketPublicAccessBlock',
        's3:GetBucketOwnershipControls',
        's3:PutBucketOwnershipControls',
        's3:GetEncryptionConfiguration',
        's3:PutEncryptionConfiguration',
        's3:GetBucketVersioning',
        's3:PutBucketVersioning',
        's3:GetBucketTagging',
        's3:PutBucketTagging',
        's3:GetBucketLocation',
        's3:ListBucket',
        's3:GetLifecycleConfiguration',
        's3:PutLifecycleConfiguration',
      ],
      [`arn:aws:s3:::${BUCKET}`, `arn:aws:s3:::${SOCIAL_BUCKET}`],
    ),
  ]);
}

export const foundationTrust = (name: (typeof FOUNDATION_ROLE_NAMES)[number]): Json =>
  name === 'foundation'
    ? githubTrust(ENVIRONMENTS.foundation)
    : serviceTrust('cloudformation.amazonaws.com');

/**
 * Resource policy de la tabla de Daywave (solo esta tabla): únicamente los roles del proyecto
 * escriben ítems, así que ni los roles SSO compartidos (`Architect`, `HighLord`) ni `generate`
 * pueden hacerlo, estén o no en el código antiguo. El rol de CloudFormation del stack es el único
 * que cambia la tabla y esta política; no hay acceso directo para la operación diaria.
 */
export const TABLE_WRITER_ROLES = [
  'admin',
  'editorial',
  'editorial-loader',
  'playlist',
  'xpost',
  'social',
  'social-operator',
  // Temporal: limpieza de datos de Spotify del estreno (ver SPOTIFY_PURGE_PARTITIONS).
  'spotify-purge',
] as const satisfies readonly RoleName[];

export function tableResourcePolicy(): Json {
  return policy([
    {
      Sid: 'DenyItemWritesOutsideProjectRoles',
      Effect: 'Deny',
      Principal: '*',
      Action: [
        'dynamodb:PutItem',
        'dynamodb:UpdateItem',
        'dynamodb:DeleteItem',
        'dynamodb:BatchWriteItem',
        'dynamodb:PartiQLInsert',
        'dynamodb:PartiQLUpdate',
        'dynamodb:PartiQLDelete',
      ],
      Resource: [tableArn],
      Condition: { ArnNotEquals: { 'aws:PrincipalArn': TABLE_WRITER_ROLES.map(roleArn) } },
    },
    {
      Sid: 'DenyTableAdministrationOutsideDeployRole',
      Effect: 'Deny',
      Principal: '*',
      Action: [
        'dynamodb:PutResourcePolicy',
        'dynamodb:DeleteResourcePolicy',
        'dynamodb:UpdateTable',
        'dynamodb:DeleteTable',
        'dynamodb:UpdateContinuousBackups',
        'dynamodb:UpdateTimeToLive',
      ],
      Resource: [tableArn],
      Condition: { ArnNotEquals: { 'aws:PrincipalArn': [roleArn('cloudformation')] } },
    },
  ]);
}

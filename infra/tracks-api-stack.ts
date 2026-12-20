import { fileURLToPath } from 'node:url';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import { HttpIamAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';
import { ADMIN_ROUTES, adminPath } from '../src/admin/route-table.ts';
import { PUBLIC_ROUTES } from '../src/api/route-table.ts';
import type { StackConfig } from './config.ts';
import {
  ACCOUNT,
  ADMIN_API_NAME,
  ALARM_PREFIX,
  ALERTS_TOPIC_NAME,
  API_NAME,
  EDITORIAL_SCHEDULE_NAME,
  FUNCTIONS,
  GITHUB_REPOSITORY,
  PLAYLIST_SCHEDULE_NAME,
  roleArn,
  SCHEDULE_NAME,
  SOCIAL_BUCKET,
  SOCIAL_IMAGE_PREFIX,
  SOCIAL_SCHEDULE_NAME,
  SSM_PREFIX,
  TABLE_NAME,
  tableResourcePolicy,
  X_POST_SCHEDULE_NAME,
  type RoleName,
} from './delivery.ts';

export interface LambdaCode {
  api: lambda.Code;
  generateDailyTrack: lambda.Code;
  syncPlaylist: lambda.Code;
  xPost: lambda.Code;
  admin: lambda.Code;
  editorial: lambda.Code;
  social: lambda.Code;
}

export interface Tracks365ApiStackProps extends StackProps {
  config: StackConfig;
  /** Solo para tests; por defecto empaqueta el resultado de `npm run build` (dist/). */
  code?: LambdaCode;
}

const THROTTLE = { rateLimit: 50, burstLimit: 100 };
/** La API protegida la usa una sola persona desde la CLI: un tope bajo limita abuso y errores. */
const ADMIN_THROTTLE = { rateLimit: 2, burstLimit: 5 };

function builtCode(directory: string): lambda.Code {
  return lambda.Code.fromAsset(fileURLToPath(new URL(`../dist/${directory}`, import.meta.url)));
}

export class Tracks365ApiStack extends Stack {
  constructor(scope: Construct, id: string, props: Tracks365ApiStackProps) {
    super(scope, id, props);
    const { config } = props;
    const code = props.code ?? {
      api: builtCode('api'),
      generateDailyTrack: builtCode('generate-daily-track'),
      syncPlaylist: builtCode('sync-playlist'),
      xPost: builtCode('x-post'),
      admin: builtCode('admin'),
      editorial: builtCode('editorial'),
      social: builtCode('social'),
    };

    // Un ítem por fecha: pk constante + sk = fecha. Permite GetItem por fecha, Query ordenado
    // para el historial y PutItem condicional (idempotencia). Escala de sobra: ~365 ítems/año.
    const table = new dynamodb.Table(this, 'TracksTable', {
      tableName: TABLE_NAME,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'date', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      // Solo los roles del proyecto escriben ítems; ver `tableResourcePolicy`.
      resourcePolicy: iam.PolicyDocument.fromJson(tableResourcePolicy()),
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const commonFunctionProps = {
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      memorySize: 256,
      environment: {
        TRACKS_TABLE_NAME: table.tableName,
        NODE_OPTIONS: '--enable-source-maps',
      },
    };

    // Los roles los crea la fundación (con sus permisos mínimos y la boundary); este stack no
    // crea ni modifica IAM: los importa como inmutables, así que ningún `grant*` agrega nada.
    const apiFunction = new lambda.Function(this, 'ApiFunction', {
      ...commonFunctionProps,
      functionName: FUNCTIONS.http,
      code: code.api,
      timeout: Duration.seconds(10),
      // Credenciales de la app de Spotify para la reproducción bajo demanda (al primer pedido).
      environment: { ...commonFunctionProps.environment, SSM_PARAMETER_PREFIX: SSM_PREFIX },
      role: this.importRole('ApiRole', 'http'),
      logGroup: this.logGroup('ApiLogs', FUNCTIONS.http),
    });

    // Reposición del catálogo. Cada fecha requiere llamadas a OpenAI y a Spotify con reintentos,
    // así que una invocación no intenta las 30: procesa un tope de fechas (CATALOG_MAX_NEW_PER_RUN)
    // y corta antes de vencer. 300 s deja margen para varias fechas con reintentos.
    const generateFunction = new lambda.Function(this, 'GenerateDailyTrackFunction', {
      ...commonFunctionProps,
      functionName: FUNCTIONS.generate,
      code: code.generateDailyTrack,
      timeout: Duration.seconds(300),
      environment: {
        ...commonFunctionProps.environment,
        SSM_PARAMETER_PREFIX: SSM_PREFIX,
        CATALOG_MAX_NEW_PER_RUN: '5',
      },
      role: this.importRole('GenerateDailyTrackRole', 'generate'),
      logGroup: this.logGroup('GenerateDailyTrackLogs', FUNCTIONS.generate),
    });

    // Sincronización de la playlist histórica: proceso independiente, con su propio rol.
    const playlistFunction = new lambda.Function(this, 'SyncPlaylistFunction', {
      ...commonFunctionProps,
      functionName: FUNCTIONS.playlist,
      code: code.syncPlaylist,
      timeout: Duration.seconds(120),
      environment: { ...commonFunctionProps.environment, SSM_PARAMETER_PREFIX: SSM_PREFIX },
      role: this.importRole('SyncPlaylistRole', 'playlist'),
      logGroup: this.logGroup('SyncPlaylistLogs', FUNCTIONS.playlist),
    });

    const xPostFunction = new lambda.Function(this, 'XPostFunction', {
      ...commonFunctionProps,
      functionName: FUNCTIONS.xpost,
      code: code.xPost,
      timeout: Duration.seconds(30),
      environment: { ...commonFunctionProps.environment, SSM_PARAMETER_PREFIX: SSM_PREFIX },
      role: this.importRole('XPostRole', 'xpost'),
      logGroup: this.logGroup('XPostLogs', FUNCTIONS.xpost),
    });

    const httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      apiName: API_NAME,
      createDefaultStage: false,
      ...(config.corsAllowedOrigins.length > 0 && {
        corsPreflight: {
          allowOrigins: config.corsAllowedOrigins,
          allowMethods: [apigwv2.CorsHttpMethod.GET],
          allowHeaders: ['content-type'],
          maxAge: Duration.days(1),
        },
      }),
    });
    const integration = new HttpLambdaIntegration('ApiIntegration', apiFunction);
    // Las mismas rutas que el router de la Lambda pública, sin comodines.
    for (const path of PUBLIC_ROUTES) {
      httpApi.addRoutes({ path, methods: [apigwv2.HttpMethod.GET], integration });
    }
    const stage = new apigwv2.HttpStage(this, 'DefaultStage', {
      httpApi,
      stageName: '$default',
      autoDeploy: true,
      throttle: THROTTLE,
    });

    // Operación editorial (06b): casos de uso con escritura, separados de la Lambda pública,
    // que sigue siendo de solo lectura. Admin responde a la API protegida; editorial es el tick.
    const adminFunction = new lambda.Function(this, 'AdminFunction', {
      ...commonFunctionProps,
      functionName: FUNCTIONS.admin,
      code: code.admin,
      memorySize: 512,
      // Por debajo del límite de integración de API Gateway (30 s).
      timeout: Duration.seconds(25),
      environment: {
        ...commonFunctionProps.environment,
        // El handler rechaza firmas de otra cuenta aunque la ruta ya exija IAM.
        ADMIN_ALLOWED_ACCOUNT: ACCOUNT,
        // MusicBrainz exige identificarse: la URL pública del proyecto, no un dato personal.
        DAYWAVE_CONTACT: `https://github.com/${GITHUB_REPOSITORY}`,
      },
      role: this.importRole('AdminRole', 'admin'),
      logGroup: this.logGroup('AdminLogs', FUNCTIONS.admin),
    });

    // Destino de los avisos operativos. La suscripción de correo se confirma a mano (no va acá).
    const alertsTopic = new sns.Topic(this, 'EditorialAlertsTopic', {
      topicName: ALERTS_TOPIC_NAME,
      displayName: 'Daywave: avisos editoriales',
    });

    const editorialFunction = new lambda.Function(this, 'EditorialFunction', {
      ...commonFunctionProps,
      functionName: FUNCTIONS.editorial,
      code: code.editorial,
      memorySize: 512,
      // El tick reparte un presupuesto de tiempo entre sus pasos y corta antes de vencer.
      timeout: Duration.seconds(300),
      environment: {
        ...commonFunctionProps.environment,
        SSM_PARAMETER_PREFIX: SSM_PREFIX,
        ALERTS_TOPIC_ARN: alertsTopic.topicArn,
        // Efemérides (08): el tick consulta MusicBrainz y Wikidata con el mismo contacto público.
        DAYWAVE_CONTACT: `https://github.com/${GITHUB_REPOSITORY}`,
      },
      role: this.importRole('EditorialRole', 'editorial'),
      logGroup: this.logGroup('EditorialLogs', FUNCTIONS.editorial),
    });

    // Los fallos se recuperan con estado persistente en el próximo tick horario.
    new lambda.CfnEventInvokeConfig(this, 'EditorialAsyncConfig', {
      functionName: editorialFunction.functionName,
      qualifier: '$LATEST',
      maximumEventAgeInSeconds: 900,
      maximumRetryAttempts: 0,
    });

    // Distribución en Meta (10): Instagram, Threads y Facebook. Rol propio bajo su boundary: lee
    // ediciones y extras, escribe solo DIST, sube las imágenes al bucket de la fundación y lee
    // las credenciales de Parameter Store. Un fallo acá no toca la web ni los demás procesos.
    const socialFunction = new lambda.Function(this, 'SocialFunction', {
      ...commonFunctionProps,
      functionName: FUNCTIONS.social,
      code: code.social,
      // Renderiza las imágenes y espera el procesamiento de los contenedores de Meta.
      memorySize: 1024,
      timeout: Duration.seconds(120),
      environment: {
        ...commonFunctionProps.environment,
        SSM_PARAMETER_PREFIX: SSM_PREFIX,
        SOCIAL_BUCKET,
        SOCIAL_IMAGE_PREFIX,
        // Interruptor por canal, versionado en deploy/production.json. Vacío = no publica nada.
        SOCIAL_CHANNELS: config.socialChannels.join(','),
      },
      role: this.importRole('SocialRole', 'social'),
      logGroup: this.logGroup('SocialLogs', FUNCTIONS.social),
    });

    // Sin reintentos automáticos: un reintento después de un resultado ambiguo podría duplicar.
    // La recuperación la hace el próximo disparo leyendo el estado DIST y reconciliando.
    new lambda.CfnEventInvokeConfig(this, 'SocialAsyncConfig', {
      functionName: socialFunction.functionName,
      qualifier: '$LATEST',
      maximumEventAgeInSeconds: 900,
      maximumRetryAttempts: 0,
    });

    // API protegida: otra API HTTP para que el CORS de la pública no la alcance (en HTTP API el
    // CORS es de toda la API) y con su propio throttle. Todas las rutas exigen SigV4: solo una
    // identidad con execute-api:Invoke sobre ellas (el perfil de Mati) puede llamarlas.
    const adminApi = new apigwv2.HttpApi(this, 'AdminHttpApi', {
      apiName: ADMIN_API_NAME,
      description: 'Operación editorial de Daywave (solo SigV4).',
      createDefaultStage: false,
      defaultAuthorizer: new HttpIamAuthorizer(),
    });
    const adminIntegration = new HttpLambdaIntegration('AdminIntegration', adminFunction);
    for (const [method, path] of ADMIN_ROUTES) {
      adminApi.addRoutes({
        path: adminPath(path),
        methods: [apigwv2.HttpMethod[method]],
        integration: adminIntegration,
      });
    }
    const adminStage = new apigwv2.HttpStage(this, 'AdminStage', {
      httpApi: adminApi,
      stageName: '$default',
      autoDeploy: true,
      throttle: ADMIN_THROTTLE,
    });

    const { hour, minute } = config.publishTime;
    new scheduler.CfnSchedule(this, 'DailyTrackSchedule', {
      name: SCHEDULE_NAME,
      description:
        'Repone las fechas sin canción de la ventana de 30 días (hora UTC configurable).',
      scheduleExpression: `cron(${minute} ${hour} * * ? *)`,
      scheduleExpressionTimezone: 'UTC',
      flexibleTimeWindow: { mode: 'OFF' },
      state: config.scheduleEnabled ? 'ENABLED' : 'DISABLED',
      target: {
        arn: generateFunction.functionArn,
        roleArn: roleArn('scheduler'),
        input: JSON.stringify({ source: 'eventbridge-scheduler' }),
        // El proceso es idempotente: reintentar es seguro, pero se acota el default (24 h).
        retryPolicy: { maximumRetryAttempts: 2, maximumEventAgeInSeconds: 3600 },
      },
    });

    const playlistTime = config.playlistSyncTime;
    new scheduler.CfnSchedule(this, 'PlaylistSyncSchedule', {
      name: PLAYLIST_SCHEDULE_NAME,
      description:
        'Agrega a la playlist anual las canciones de días ya terminados en todas las zonas (>= 12:00 UTC).',
      scheduleExpression: `cron(${playlistTime.minute} ${playlistTime.hour} * * ? *)`,
      scheduleExpressionTimezone: 'UTC',
      flexibleTimeWindow: { mode: 'OFF' },
      state: config.playlistScheduleEnabled ? 'ENABLED' : 'DISABLED',
      target: {
        arn: playlistFunction.functionArn,
        roleArn: roleArn('scheduler'),
        input: JSON.stringify({ source: 'eventbridge-scheduler' }),
        // Sincronizar es idempotente (lee la playlist antes de agregar): reintentar es seguro.
        retryPolicy: { maximumRetryAttempts: 2, maximumEventAgeInSeconds: 3600 },
      },
    });

    new scheduler.CfnSchedule(this, 'XPostSchedule', {
      name: X_POST_SCHEDULE_NAME,
      description: 'Publica en X la edición del día a las 12:00 UTC.',
      scheduleExpression: 'cron(0 12 * * ? *)',
      scheduleExpressionTimezone: 'UTC',
      flexibleTimeWindow: { mode: 'OFF' },
      state: config.xPostScheduleEnabled ? 'ENABLED' : 'DISABLED',
      target: {
        arn: xPostFunction.functionArn,
        roleArn: roleArn('scheduler'),
        input: JSON.stringify({ scheduledTime: '<aws.scheduler.scheduled-time>' }),
        retryPolicy: { maximumRetryAttempts: 0, maximumEventAgeInSeconds: 3600 },
      },
    });

    // Tick editorial: cada hora en punto. Cada paso decide si le toca (cierre del sábado,
    // controles de disponibilidad, revalidación); el propio tick tiene además su guarda en CONFIG.
    new scheduler.CfnSchedule(this, 'EditorialTickSchedule', {
      name: EDITORIAL_SCHEDULE_NAME,
      description: 'Tick horario de la operación editorial (cierre, revalidación, banco, avisos).',
      scheduleExpression: 'cron(0 * * * ? *)',
      scheduleExpressionTimezone: 'UTC',
      flexibleTimeWindow: { mode: 'OFF' },
      state: config.editorialScheduleEnabled ? 'ENABLED' : 'DISABLED',
      target: {
        arn: editorialFunction.functionArn,
        roleArn: roleArn('scheduler'),
        input: JSON.stringify({ scheduledTime: '<aws.scheduler.scheduled-time>' }),
        // El siguiente tick retoma: no se reintenta uno vencido.
        retryPolicy: { maximumRetryAttempts: 1, maximumEventAgeInSeconds: 900 },
      },
    });

    // Distribución en Meta: cada 15 minutos; cada canal decide si le toca (edición visible y
    // sin DIST terminado). Nace DISABLED y solo lo enciende `socialScheduleEnabled`.
    new scheduler.CfnSchedule(this, 'SocialSchedule', {
      name: SOCIAL_SCHEDULE_NAME,
      description: 'Distribuye en Instagram, Threads y Facebook las ediciones ya visibles.',
      scheduleExpression: 'cron(0/15 * * * ? *)',
      scheduleExpressionTimezone: 'UTC',
      flexibleTimeWindow: { mode: 'OFF' },
      state: config.socialScheduleEnabled ? 'ENABLED' : 'DISABLED',
      target: {
        arn: socialFunction.functionArn,
        roleArn: roleArn('scheduler'),
        input: JSON.stringify({ scheduledTime: '<aws.scheduler.scheduled-time>' }),
        retryPolicy: { maximumRetryAttempts: 0, maximumEventAgeInSeconds: 900 },
      },
    });

    this.alarms(alertsTopic, {
      generate: generateFunction,
      playlist: playlistFunction,
      xpost: xPostFunction,
      editorial: editorialFunction,
      social: socialFunction,
    });

    new CfnOutput(this, 'ApiUrl', { value: stage.url });
    new CfnOutput(this, 'AdminApiUrl', { value: adminStage.url });
    new CfnOutput(this, 'EditorialAlertsTopicArn', { value: alertsTopic.topicArn });
    new CfnOutput(this, 'TracksTableName', { value: table.tableName });
  }

  /**
   * Una alarma por Lambda de proceso programado: cualquier error en 5 minutos avisa al mismo
   * tópico que los avisos editoriales. No hay acción al volver a OK (un aviso por falla).
   * El tick editorial lanza error cuando falla un paso o el envío a SNS, así que también llega
   * por acá si SNS se recupera; si SNS no responde, la incidencia queda en ALERT igualmente.
   */
  private alarms(
    topic: sns.ITopic,
    functions: Partial<Record<keyof typeof FUNCTIONS, lambda.Function>>,
  ) {
    const action = new cloudwatchActions.SnsAction(topic);
    for (const [key, fn] of Object.entries(functions)) {
      const alarmName = `${FUNCTIONS[key as keyof typeof FUNCTIONS]}-errors`;
      if (!alarmName.startsWith(ALARM_PREFIX))
        throw new Error(`Alarma fuera del prefijo: ${alarmName}`);
      const alarm = new cloudwatch.Alarm(this, `${fn.node.id}ErrorsAlarm`, {
        alarmName,
        alarmDescription: 'Una invocación terminó con error: revisar los logs de la función.',
        metric: fn.metricErrors({ period: Duration.minutes(5), statistic: cloudwatch.Stats.SUM }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      alarm.addAlarmAction(action);
    }
  }

  private importRole(id: string, name: RoleName): iam.IRole {
    return iam.Role.fromRoleArn(this, id, roleArn(name), { mutable: false });
  }

  private logGroup(id: string, functionName: string): logs.LogGroup {
    return new logs.LogGroup(this, id, {
      logGroupName: `/aws/lambda/${functionName}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
  }
}

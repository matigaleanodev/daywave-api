import { readFileSync } from 'node:fs';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { Code } from 'aws-cdk-lib/aws-lambda';
import { describe, expect, it } from 'vitest';
import {
  ceilingPolicy,
  foundationCloudformationPolicy,
  FUNCTIONS,
  MANAGED_POLICY_MAX_CHARS,
  META_APP_ID_PARAMETER,
  META_SSM_PARAMETERS,
  roleArn,
  roleBoundary,
  rolePolicies,
  roleTrust,
  SOCIAL_BUCKET,
  SOCIAL_IMAGE_PREFIX,
  SOCIAL_READ_PARTITIONS,
  SOCIAL_ROTATING_PARAMETERS,
  SOCIAL_SCHEDULE_NAME,
  SOCIAL_WRITE_PARTITIONS,
  SSM_PREFIX,
} from '../../infra/delivery.ts';
import type { StackConfig } from '../../infra/config.ts';
import { FoundationStack } from '../../infra/foundation-stack.ts';
import { Tracks365ApiStack } from '../../infra/tracks-api-stack.ts';

type Statement = { Action: string[]; Resource: string[]; Condition?: Record<string, unknown> };

const ACCOUNT = '650387442642';
const TABLE = `arn:aws:dynamodb:us-east-1:${ACCOUNT}:table/tracks365-tracks`;
const parameterArn = (name: string) => `arn:aws:ssm:us-east-1:${ACCOUNT}:parameter${name}`;
const roles = () => rolePolicies() as unknown as Record<string, Statement[]>;
const grants = (list: Statement[]) =>
  list.flatMap(({ Action, Resource, Condition }) =>
    Action.flatMap((action) => Resource.map((resource) => ({ action, resource, Condition }))),
  );
const leadingKeys = (condition: Record<string, unknown> | undefined) =>
  Object.entries(condition ?? {})
    .filter(([operator]) => operator.startsWith('ForAllValues:'))
    .flatMap(
      ([, inner]) => ((inner as Record<string, unknown>)['dynamodb:LeadingKeys'] as string[]) ?? [],
    );

describe('distribución en Meta (sesión 10): rol social', () => {
  it('es un rol de ejecución de Lambda con su propia boundary de distribución', () => {
    expect(roleBoundary('social')).toBe(
      `arn:aws:iam::${ACCOUNT}:policy/tracks365-distribution-ceiling`,
    );
    expect(JSON.stringify(roleTrust('social'))).toContain('lambda.amazonaws.com');
    expect(FUNCTIONS.social).toBe('tracks365-api-social');
  });

  it('lee las proyecciones públicas y DIST, y escribe solo DIST, siempre con clave de partición', () => {
    const dynamo = grants(roles().social!).filter(({ action }) => action.startsWith('dynamodb:'));
    expect(dynamo.length).toBeGreaterThan(0);
    for (const grant of dynamo) {
      expect(grant.resource).toBe(TABLE);
      expect(grant.Condition).toMatchObject({ Null: { 'dynamodb:LeadingKeys': 'false' } });
    }
    const keysFor = (actions: string[]) =>
      new Set(
        dynamo
          .filter(({ action }) => actions.includes(action))
          .flatMap((g) => leadingKeys(g.Condition)),
      );
    expect(SOCIAL_WRITE_PARTITIONS).toEqual(['DIST']);
    expect([...keysFor(['dynamodb:PutItem', 'dynamodb:UpdateItem'])]).toEqual(['DIST']);
    expect([...keysFor(['dynamodb:GetItem', 'dynamodb:Query'])].sort()).toEqual(
      [...SOCIAL_READ_PARTITIONS].sort(),
    );
    expect([...SOCIAL_READ_PARTITIONS].sort()).toEqual(['DIST', 'EXTRA', 'TRACK']);
    // Nunca la planificación editorial, propuestas, vetos ni la partición del bot de X.
    for (const hidden of ['DAY', 'ENTRY', 'VETO', 'REQ', 'BANK', 'xpost', 'EPH', 'SHADOW']) {
      expect(SOCIAL_READ_PARTITIONS).not.toContain(hidden);
    }
    const actions = new Set(dynamo.map(({ action }) => action));
    // Las transiciones de DIST son UpdateItem condicionales: un PutItem podría pisar un estado.
    for (const forbidden of [
      'dynamodb:PutItem',
      'dynamodb:DeleteItem',
      'dynamodb:Scan',
      'dynamodb:BatchWriteItem',
    ]) {
      expect(actions.has(forbidden)).toBe(false);
    }
  });

  it('solo el operador ensaya en DISTPRE y usa las imágenes de prueba del bucket productivo', () => {
    const { 'social-operator': operator, ...other } = roles();
    expect(JSON.stringify(other)).not.toContain('DISTPRE');
    const allowed = grants(operator!);
    const writes = allowed.filter(({ action }) => action === 'dynamodb:UpdateItem');
    expect(writes).toHaveLength(1);
    expect(leadingKeys(writes[0]?.Condition)).toEqual(['DISTPRE']);
    expect(
      allowed.filter(({ action }) => action.startsWith('s3:')).map(({ resource }) => resource),
    ).toEqual(Array(2).fill(`arn:aws:s3:::${SOCIAL_BUCKET}/${SOCIAL_IMAGE_PREFIX}pre_*`));
    expect(allowed.some(({ action }) => action === 'ssm:PutParameter')).toBe(false);
    expect(JSON.stringify(operator)).not.toMatch(/"DIST"|spotify|openai|\/x\//);
  });

  it('lee solo los parámetros de Meta y reescribe solo los tokens que rotan', () => {
    const ssm = grants(roles().social!).filter(({ action }) => action.startsWith('ssm:'));
    const read = ssm.filter(({ action }) => action === 'ssm:GetParameters').map((g) => g.resource);
    const write = ssm.filter(({ action }) => action === 'ssm:PutParameter').map((g) => g.resource);
    expect(read.sort()).toEqual(META_SSM_PARAMETERS.map(parameterArn).sort());
    // El token rotativo además se lee solo con GetParameter, por su fecha de modificación.
    const single = ssm.filter(({ action }) => action === 'ssm:GetParameter').map((g) => g.resource);
    expect(write.sort()).toEqual(SOCIAL_ROTATING_PARAMETERS.map(parameterArn).sort());
    expect(single.sort()).toEqual(SOCIAL_ROTATING_PARAMETERS.map(parameterArn).sort());
    for (const name of SOCIAL_ROTATING_PARAMETERS) expect(META_SSM_PARAMETERS).toContain(name);
    expect(new Set(ssm.map(({ action }) => action))).toEqual(
      new Set(['ssm:GetParameters', 'ssm:GetParameter', 'ssm:PutParameter']),
    );
    // Ni Spotify, ni OpenAI, ni X: cada canal tiene sus credenciales.
    expect(JSON.stringify(roles().social)).not.toMatch(/spotify|openai|\/x\//);
    for (const name of META_SSM_PARAMETERS) expect(name).toMatch(/^\/tracks365\/(meta|threads)\//);
  });

  it('solo sube y lee imágenes bajo su prefijo del bucket social', () => {
    const s3 = grants(roles().social!).filter(({ action }) => action.startsWith('s3:'));
    expect(new Set(s3.map(({ action }) => action))).toEqual(
      new Set(['s3:PutObject', 's3:GetObject']),
    );
    for (const grant of s3) {
      expect(grant.resource).toBe(`arn:aws:s3:::${SOCIAL_BUCKET}/${SOCIAL_IMAGE_PREFIX}*`);
    }
  });

  it('no tiene permisos fuera de logs, DynamoDB, SSM y S3', () => {
    const services = new Set(grants(roles().social!).map(({ action }) => action.split(':')[0]));
    expect([...services].sort()).toEqual(['dynamodb', 'logs', 's3', 'ssm']);
    expect(JSON.stringify(roles().social)).not.toContain('sns:');
  });

  it('ningún otro rol de ejecución ve DIST ni las credenciales de Meta', () => {
    for (const [name, list] of Object.entries(roles())) {
      if (['social', 'social-operator', 'meta-secrets'].includes(name)) continue;
      expect(JSON.stringify(list), name).not.toMatch(/"DIST"|\/tracks365\/(meta|threads)\//);
      expect(JSON.stringify(list), name).not.toContain(SOCIAL_BUCKET);
    }
  });

  it('el Scheduler solo puede invocar la Lambda social entre las nuevas y CloudFormation puede pasarle el rol', () => {
    const invoke = grants(roles().scheduler!).map((g) => g.resource);
    expect(invoke).toContain(`arn:aws:lambda:us-east-1:${ACCOUNT}:function:tracks365-api-social`);
    const passToLambda = roles().cloudformation!.filter(
      (s) =>
        s.Action.includes('iam:PassRole') &&
        JSON.stringify(s.Condition).includes('lambda.amazonaws.com'),
    );
    expect(passToLambda.flatMap((s) => s.Resource)).toContain(
      `arn:aws:iam::${ACCOUNT}:role/tracks365-social`,
    );
    const schedules = grants(roles().cloudformation!)
      .filter(({ action }) => action === 'scheduler:CreateSchedule')
      .map((g) => g.resource);
    expect(schedules).toContain(
      `arn:aws:scheduler:us-east-1:${ACCOUNT}:schedule/default/${SOCIAL_SCHEDULE_NAME}`,
    );
  });

  it('el rol dedicado sincroniza exclusivamente los parámetros de Meta y Threads', () => {
    const synced = grants(roles()['meta-secrets']!)
      .filter(({ action }) => action === 'ssm:PutParameter')
      .map((g) => g.resource);
    expect(synced).toContain(parameterArn(META_APP_ID_PARAMETER));
    expect(synced).toHaveLength(8);
    expect(synced.every((arn) => /\/tracks365\/(meta|threads)\//u.test(arn))).toBe(true);
    for (const name of META_SSM_PARAMETERS) expect(synced).toContain(parameterArn(name));
    // Huellas de los tokens que rota la Lambda: evitan que una sincronización pise uno ya renovado.
    for (const name of SOCIAL_ROTATING_PARAMETERS) {
      expect(synced).toContain(parameterArn(`${name}-seed-sha256`));
    }
    expect(
      grants(roles()['meta-secrets']!).filter(({ action }) => action === 'ssm:GetParameterHistory'),
    ).toHaveLength(SOCIAL_ROTATING_PARAMETERS.length);
  });

  it('las boundaries y la política de la fundación siguen dentro de las cuotas de IAM', () => {
    for (const group of ['runtime', 'delivery'] as const) {
      expect(JSON.stringify(ceilingPolicy(group)).length, group).toBeLessThanOrEqual(
        MANAGED_POLICY_MAX_CHARS,
      );
    }
    expect(JSON.stringify(foundationCloudformationPolicy()).length).toBeLessThanOrEqual(10240);
  });
});

describe('distribución en Meta (sesión 10): bucket de imágenes de la fundación', () => {
  const template = () => Template.fromStack(new FoundationStack(new App(), 'Foundation'));

  it('es privado, cifrado, retenido, solo TLS y con vida acotada', () => {
    template().hasResource('AWS::S3::Bucket', {
      Properties: {
        BucketName: SOCIAL_BUCKET,
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          IgnorePublicAcls: true,
          BlockPublicPolicy: true,
          RestrictPublicBuckets: true,
        },
        OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
          ],
        },
        LifecycleConfiguration: {
          Rules: [
            {
              Id: 'ExpireSocialImages',
              Status: 'Enabled',
              ExpirationInDays: 30,
              AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
            },
          ],
        },
      },
      DeletionPolicy: 'Retain',
    });
    const policies = Object.values(template().findResources('AWS::S3::BucketPolicy'));
    const social = policies.find((p) => JSON.stringify(p).includes(SOCIAL_BUCKET));
    expect(JSON.stringify(social)).toContain('"aws:SecureTransport":"false"');
    expect(JSON.stringify(social)).not.toMatch(/"Effect":"Allow"/);
  });

  it('la política de CloudFormation de la fundación lo administra con el nombre exacto', () => {
    const resources = (
      foundationCloudformationPolicy() as { Statement: Statement[] }
    ).Statement.filter((s) => s.Action.includes('s3:CreateBucket')).flatMap((s) => s.Resource);
    expect(resources).toContain(`arn:aws:s3:::${SOCIAL_BUCKET}`);
    expect(resources.some((r) => r.includes('*'))).toBe(false);
  });
});

describe('distribución en Meta (sesión 10): stack de la API', () => {
  const config: StackConfig = {
    corsAllowedOrigins: [],
    publishTime: { hour: 0, minute: 0 },
    scheduleEnabled: false,
    playlistSyncTime: { hour: 12, minute: 30 },
    playlistScheduleEnabled: false,
    xPostScheduleEnabled: false,
    editorialScheduleEnabled: false,
    socialScheduleEnabled: false,
    socialChannels: [],
  };
  const synth = (overrides: Partial<StackConfig> = {}) => {
    const code = Code.fromInline('x');
    return Template.fromStack(
      new Tracks365ApiStack(new App(), 'Social', {
        config: { ...config, ...overrides },
        code: {
          api: code,
          generateDailyTrack: code,
          syncPlaylist: code,
          xPost: code,
          admin: code,
          editorial: code,
          social: code,
        },
      }),
    );
  };

  it('la Lambda social usa su rol precreado, el bucket de imágenes y Parameter Store', () => {
    synth().hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: FUNCTIONS.social,
      Role: roleArn('social'),
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      Timeout: 120,
      MemorySize: 1024,
      Environment: {
        Variables: Match.objectLike({
          TRACKS_TABLE_NAME: Match.anyValue(),
          SSM_PARAMETER_PREFIX: SSM_PREFIX,
          SOCIAL_BUCKET: SOCIAL_BUCKET,
          SOCIAL_IMAGE_PREFIX: SOCIAL_IMAGE_PREFIX,
          SOCIAL_CHANNELS: '',
        }),
      },
    });
  });

  it('su Scheduler cada 15 minutos nace DISABLED y no lo enciende ningún otro interruptor', () => {
    const schedule = {
      Name: SOCIAL_SCHEDULE_NAME,
      ScheduleExpression: 'cron(0/15 * * * ? *)',
      ScheduleExpressionTimezone: 'UTC',
      FlexibleTimeWindow: { Mode: 'OFF' },
      Target: Match.objectLike({
        RoleArn: roleArn('scheduler'),
        Input: JSON.stringify({ scheduledTime: '<aws.scheduler.scheduled-time>' }),
        // La recuperación es por el estado DIST en el próximo disparo, no por reintentos.
        RetryPolicy: { MaximumRetryAttempts: 0, MaximumEventAgeInSeconds: 900 },
      }),
    };
    synth().hasResourceProperties('AWS::Scheduler::Schedule', { ...schedule, State: 'DISABLED' });
    synth({
      scheduleEnabled: true,
      playlistScheduleEnabled: true,
      xPostScheduleEnabled: true,
      editorialScheduleEnabled: true,
    }).hasResourceProperties('AWS::Scheduler::Schedule', {
      Name: SOCIAL_SCHEDULE_NAME,
      State: 'DISABLED',
    });
    synth({ socialScheduleEnabled: true }).hasResourceProperties('AWS::Scheduler::Schedule', {
      Name: SOCIAL_SCHEDULE_NAME,
      State: 'ENABLED',
    });
    // X sigue apagado aunque se encienda la distribución en Meta.
    synth({ socialScheduleEnabled: true }).hasResourceProperties('AWS::Scheduler::Schedule', {
      Name: 'tracks365-x-post',
      State: 'DISABLED',
    });
  });

  it('las invocaciones asíncronas no se reintentan solas: un reintento podría duplicar una publicación ambigua', () => {
    synth().hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      Qualifier: '$LATEST',
      MaximumRetryAttempts: 0,
      MaximumEventAgeInSeconds: 900,
      FunctionName: Match.anyValue(),
    });
    const configs = Object.values(synth().findResources('AWS::Lambda::EventInvokeConfig'));
    expect(configs).toHaveLength(2);
  });

  it('los canales habilitados llegan a la Lambda en orden fijo', () => {
    synth({ socialChannels: ['instagram', 'facebook'] }).hasResourceProperties(
      'AWS::Lambda::Function',
      {
        FunctionName: FUNCTIONS.social,
        Environment: { Variables: Match.objectLike({ SOCIAL_CHANNELS: 'instagram,facebook' }) },
      },
    );
  });

  it('no crea el bucket ni IAM en el stack de la API', () => {
    const template = synth();
    template.resourceCountIs('AWS::S3::Bucket', 0);
    template.resourceCountIs('AWS::IAM::Role', 0);
    template.resourceCountIs('AWS::IAM::Policy', 0);
  });
});

describe('distribución en Meta (sesión 10): secretos', () => {
  const dispatch = readFileSync(
    new URL('../../.github/workflows/sync-secrets.yml', import.meta.url),
    'utf8',
  );
  // El job directo de Meta y Threads es el último; el de Spotify y X queda antes.
  const workflow = dispatch.slice(dispatch.indexOf('  sync-meta-threads:'));

  it('sync-secrets copia los seis secretos de Meta y Threads a Parameter Store, nunca a Secrets Manager', () => {
    for (const secret of [
      'META_APP_SECRET',
      'META_PAGE_ID',
      'META_PAGE_ACCESS_TOKEN',
      'META_INSTAGRAM_USER_ID',
      'THREADS_USER_ID',
      'THREADS_ACCESS_TOKEN',
    ]) {
      expect(workflow).toContain(`${secret}: \${{ secrets.${secret} }}`);
    }
    expect(workflow).toContain('node scripts/sync-meta-secrets.ts');
    expect(workflow).toContain('META_APP_ID: ${{ vars.META_APP_ID }}');
    expect(workflow).toContain('environment: secrets');
    expect(workflow).toContain('role/tracks365-meta-secrets');
    expect(workflow).not.toMatch(/SPOTIFY_|X_CONSUMER_|sync-(spotify|x)-secrets/);
    expect(dispatch).toContain("inputs.scope == 'meta-threads'");
    expect(dispatch).toContain("inputs.scope == 'spotify-x'");
    expect(workflow.toLowerCase()).not.toContain('secretsmanager');
    // Ningún paso del workflow imprime secretos en el resumen: solo nombres y acciones.
    expect(workflow).not.toMatch(/echo .*secrets\./);
  });
});

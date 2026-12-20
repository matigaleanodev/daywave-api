import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { Code } from 'aws-cdk-lib/aws-lambda';
import { describe, expect, it } from 'vitest';
import type { StackConfig } from '../../infra/config.ts';
import { ADMIN_ROUTE_KEYS } from '../../src/admin/route-table.ts';
import { createRoutes, type ApiDependencies } from '../../src/api/routes.ts';
import {
  ADMIN_API_NAME,
  ALARM_PREFIX,
  ALERTS_TOPIC_NAME,
  API_NAME,
  EDITORIAL_SCHEDULE_NAME,
  FUNCTIONS,
  PLAYLIST_SCHEDULE_NAME,
  roleArn,
  rolePolicies,
  RETIRED_DAILY_SCHEDULE_NAME,
  RETIRED_GENERATE_FUNCTION,
  SSM_PREFIX,
  TABLE_NAME,
  X_POST_SCHEDULE_NAME,
} from '../../infra/delivery.ts';
import { Tracks365ApiStack } from '../../infra/tracks-api-stack.ts';

const baseConfig: StackConfig = {
  corsAllowedOrigins: ['https://365tracks.example'],
  playlistSyncTime: { hour: 12, minute: 30 },
  playlistScheduleEnabled: false,
  xPostScheduleEnabled: false,
  editorialScheduleEnabled: false,
  socialScheduleEnabled: false,
  socialChannels: [],
};

function synth(config: StackConfig = baseConfig): Template {
  const app = new App();
  const stack = new Tracks365ApiStack(app, 'TestStack', {
    config,
    code: {
      api: Code.fromInline('x'),
      syncPlaylist: Code.fromInline('x'),
      xPost: Code.fromInline('x'),
      admin: Code.fromInline('x'),
      editorial: Code.fromInline('x'),
      social: Code.fromInline('x'),
    },
  });
  return Template.fromStack(stack);
}

interface RouteProps {
  RouteKey: string;
  AuthorizationType: string;
  ApiId: { Ref: string };
}

function routesOf(template: Template, apiLogicalPrefix: string): RouteProps[] {
  return Object.values(template.findResources('AWS::ApiGatewayV2::Route'))
    .map((route) => route.Properties as RouteProps)
    .filter((route) => route.ApiId.Ref.startsWith(apiLogicalPrefix));
}

describe('Tracks365ApiStack', () => {
  it('crea las APIs con los nombres que la política IAM de CloudFormation permite', () => {
    const apiNames = Object.values(synth().findResources('AWS::ApiGatewayV2::Api')).map(
      (resource) => (resource.Properties as { Name: string }).Name,
    );
    const allowed = rolePolicies().cloudformation.flatMap((statement) => {
      const condition = (
        statement as { Condition?: { StringEquals?: Record<string, string | string[]> } }
      ).Condition;
      const name = condition?.StringEquals?.['apigateway:Request/ApiName'];
      return name ? [name].flat() : [];
    });

    expect(allowed.sort()).toEqual([ADMIN_API_NAME, API_NAME].sort());
    expect(apiNames.sort()).toEqual(allowed);
  });

  it('define la tabla con clave por fecha, on-demand, PITR y retención', () => {
    const template = synth();
    template.hasResource('AWS::DynamoDB::Table', {
      Properties: {
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'date', KeyType: 'RANGE' },
        ],
        BillingMode: 'PAY_PER_REQUEST',
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        DeletionProtectionEnabled: true,
        ResourcePolicy: {
          PolicyDocument: {
            Statement: Match.arrayWith([
              Match.objectLike({ Sid: 'DenyItemWritesOutsideProjectRoles', Effect: 'Deny' }),
              Match.objectLike({ Sid: 'DenyTableAdministrationOutsideDeployRole' }),
            ]),
          },
        },
      },
      DeletionPolicy: 'Retain',
    });
  });

  it('crea seis Lambdas ARM64 con Node.js 24', () => {
    const template = synth();
    template.resourceCountIs('AWS::Lambda::Function', 6);
    template.allResourcesProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
    });
  });

  it('expone en la API pública solo sus rutas GET (ordinarias, extraordinarias y reproducción), sin comodines', () => {
    const routes = routesOf(synth(), 'HttpApi');
    const keys = routes.map((route) => route.RouteKey).sort();
    expect(keys).toEqual([
      'GET /api/extras',
      'GET /api/extras/{date}/{id}',
      'GET /api/extras/{date}/{id}/spotify',
      'GET /api/tracks',
      'GET /api/tracks/today',
      'GET /api/tracks/{date}',
      'GET /api/tracks/{date}/spotify',
    ]);
    for (const route of routes) {
      expect(route.AuthorizationType).toBe('NONE');
    }
  });

  it('las rutas de API Gateway son exactamente las del router de la Lambda pública', () => {
    // El router solo arma closures: las dependencias se usan al atender un pedido.
    const handled = createRoutes({} as ApiDependencies)
      .map((route) => `${route.method} ${route.path}`)
      .sort();
    const declared = routesOf(synth(), 'HttpApi')
      .map((route) => route.RouteKey)
      .sort();
    expect(declared).toEqual(handled);
  });

  it('la API protegida declara exactamente sus rutas, todas con IAM, sin CORS ni comodines', () => {
    const template = synth();
    const routes = routesOf(template, 'AdminHttpApi');
    expect(routes.map((route) => route.RouteKey).sort()).toEqual([...ADMIN_ROUTE_KEYS].sort());
    for (const route of routes) {
      expect(route.AuthorizationType).toBe('AWS_IAM');
      expect(route.RouteKey).toMatch(/^(GET|POST|PUT|PATCH|DELETE) \/api\/admin\//);
      expect(route.RouteKey).not.toMatch(/proxy|\$default|ANY/);
    }
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      Name: ADMIN_API_NAME,
      CorsConfiguration: Match.absent(),
    });
    // Aun con orígenes configurados, el CORS solo es de la pública.
    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      ApiId: { Ref: Match.stringLikeRegexp('^AdminHttpApi') },
      DefaultRouteSettings: { ThrottlingRateLimit: 2, ThrottlingBurstLimit: 5 },
    });
  });

  it('la Lambda admin y la editorial usan sus roles, separados de la pública', () => {
    const template = synth();
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: FUNCTIONS.admin,
      Role: roleArn('admin'),
      Timeout: 25,
      Environment: Match.objectLike({
        Variables: Match.objectLike({
          DAYWAVE_CONTACT: 'https://github.com/matigaleanodev/daywave-api',
        }),
      }),
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: FUNCTIONS.editorial,
      Role: roleArn('editorial'),
      Timeout: 300,
      Environment: Match.objectLike({
        Variables: Match.objectLike({
          SSM_PARAMETER_PREFIX: SSM_PREFIX,
          ALERTS_TOPIC_ARN: Match.anyValue(),
          // Efemérides (08): el tick consulta MusicBrainz, que exige identificarse.
          DAYWAVE_CONTACT: 'https://github.com/matigaleanodev/daywave-api',
        }),
      }),
    });
    template.hasResourceProperties('AWS::SNS::Topic', { TopicName: ALERTS_TOPIC_NAME });
    template.resourceCountIs('AWS::SNS::Subscription', 0);
  });

  it('limita la cola asíncrona de la Lambda editorial, aparte de la entrega del Scheduler', () => {
    const template = synth();
    // Editorial y social (sesión 10); la social se verifica en social.test.ts.
    template.resourceCountIs('AWS::Lambda::EventInvokeConfig', 2);
    template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      FunctionName: {
        Ref: template.getResourceId('AWS::Lambda::Function', {
          Properties: { FunctionName: FUNCTIONS.editorial },
        }),
      },
      Qualifier: '$LATEST',
      MaximumRetryAttempts: 0,
      MaximumEventAgeInSeconds: 900,
    });
    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      Name: EDITORIAL_SCHEDULE_NAME,
      Target: Match.objectLike({
        RetryPolicy: { MaximumRetryAttempts: 1, MaximumEventAgeInSeconds: 900 },
      }),
    });
  });

  it('el tick editorial es horario y queda DISABLED salvo autorización', () => {
    synth().hasResourceProperties('AWS::Scheduler::Schedule', {
      Name: EDITORIAL_SCHEDULE_NAME,
      ScheduleExpression: 'cron(0 * * * ? *)',
      ScheduleExpressionTimezone: 'UTC',
      State: 'DISABLED',
      Target: Match.objectLike({ RoleArn: roleArn('scheduler') }),
    });
    synth({ ...baseConfig, editorialScheduleEnabled: true }).hasResourceProperties(
      'AWS::Scheduler::Schedule',
      { Name: EDITORIAL_SCHEDULE_NAME, State: 'ENABLED' },
    );
    synth({
      ...baseConfig,
      playlistScheduleEnabled: true,
      xPostScheduleEnabled: true,
    }).hasResourceProperties('AWS::Scheduler::Schedule', {
      Name: EDITORIAL_SCHEDULE_NAME,
      State: 'DISABLED',
    });
  });

  it('alarma de errores por cada proceso programado, al tópico de avisos y sin IAM', () => {
    const template = synth();
    const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm')).map(
      (alarm) => alarm.Properties as Record<string, unknown>,
    );
    expect(alarms.map((a) => a.AlarmName).sort()).toEqual(
      [FUNCTIONS.editorial, FUNCTIONS.playlist, FUNCTIONS.xpost, FUNCTIONS.social]
        .map((name) => `${name}-errors`)
        .sort(),
    );
    const topic = Object.keys(template.findResources('AWS::SNS::Topic'));
    expect(topic).toHaveLength(1);
    for (const alarm of alarms) {
      expect(String(alarm.AlarmName).startsWith(ALARM_PREFIX)).toBe(true);
      expect(alarm).toMatchObject({
        MetricName: 'Errors',
        Namespace: 'AWS/Lambda',
        Statistic: 'Sum',
        Period: 300,
        Threshold: 1,
        EvaluationPeriods: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        TreatMissingData: 'notBreaching',
        AlarmActions: [{ Ref: topic[0] }],
      });
      expect(alarm.OKActions).toBeUndefined();
    }
    // La acción de SNS no agrega una política al tópico ni otro IAM.
    template.resourceCountIs('AWS::SNS::TopicPolicy', 0);
    template.resourceCountIs('AWS::SNS::Subscription', 0);
  });

  it('configura CORS desde la configuración y lo omite si está vacía', () => {
    synth().hasResourceProperties('AWS::ApiGatewayV2::Api', {
      CorsConfiguration: Match.objectLike({
        AllowOrigins: ['https://365tracks.example'],
        AllowMethods: ['GET'],
      }),
    });
    synth({ ...baseConfig, corsAllowedOrigins: [] }).hasResourceProperties(
      'AWS::ApiGatewayV2::Api',
      {
        CorsConfiguration: Match.absent(),
      },
    );
  });

  it('no incluye el generador legado: ni su Lambda, ni su Scheduler, ni su alarma', () => {
    const template = synth();
    const names = (type: string, key: string) =>
      Object.values(template.findResources(type)).map((r) => r.Properties[key] as unknown);
    expect(names('AWS::Lambda::Function', 'FunctionName')).not.toContain(RETIRED_GENERATE_FUNCTION);
    expect(names('AWS::Scheduler::Schedule', 'Name')).not.toContain(RETIRED_DAILY_SCHEDULE_NAME);
    expect(names('AWS::CloudWatch::Alarm', 'AlarmName')).not.toContain(
      `${RETIRED_GENERATE_FUNCTION}-errors`,
    );
    expect(names('AWS::Logs::LogGroup', 'LogGroupName')).not.toContain(
      `/aws/lambda/${RETIRED_GENERATE_FUNCTION}`,
    );
  });

  it('programa la playlist a las 12:30 UTC, deshabilitada por defecto', () => {
    const template = synth();
    template.resourceCountIs('AWS::Scheduler::Schedule', 4);
    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      Name: PLAYLIST_SCHEDULE_NAME,
      ScheduleExpression: 'cron(30 12 * * ? *)',
      ScheduleExpressionTimezone: 'UTC',
      State: 'DISABLED',
    });
    synth({ ...baseConfig, playlistScheduleEnabled: true }).hasResourceProperties(
      'AWS::Scheduler::Schedule',
      { Name: PLAYLIST_SCHEDULE_NAME, State: 'ENABLED' },
    );
    // Habilitar otro proceso no habilita la playlist.
    synth({ ...baseConfig, xPostScheduleEnabled: true }).hasResourceProperties(
      'AWS::Scheduler::Schedule',
      { Name: PLAYLIST_SCHEDULE_NAME, State: 'DISABLED' },
    );
  });

  it.each([
    [{ xPostScheduleEnabled: false, playlistScheduleEnabled: false }, 'DISABLED', 'DISABLED'],
    [{ xPostScheduleEnabled: true, playlistScheduleEnabled: false }, 'ENABLED', 'DISABLED'],
    [{ xPostScheduleEnabled: false, playlistScheduleEnabled: true }, 'DISABLED', 'ENABLED'],
    [{ xPostScheduleEnabled: true, playlistScheduleEnabled: true }, 'ENABLED', 'ENABLED'],
  ])('cada Scheduler refleja solo su flag %j', (flags, xpost, playlist) => {
    const template = synth({ ...baseConfig, ...flags });
    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      Name: X_POST_SCHEDULE_NAME,
      State: xpost,
    });
    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      Name: PLAYLIST_SCHEDULE_NAME,
      State: playlist,
    });
  });

  it('programa X a las 12:00 UTC, deshabilitado e independiente', () => {
    synth().allResourcesProperties('AWS::Scheduler::Schedule', { State: 'DISABLED' });
    synth().hasResourceProperties('AWS::Scheduler::Schedule', {
      Name: 'tracks365-x-post',
      ScheduleExpression: 'cron(0 12 * * ? *)',
      ScheduleExpressionTimezone: 'UTC',
      State: 'DISABLED',
      Target: Match.objectLike({
        Input: JSON.stringify({ scheduledTime: '<aws.scheduler.scheduled-time>' }),
        RoleArn: roleArn('scheduler'),
      }),
    });
    synth({ ...baseConfig, xPostScheduleEnabled: true }).hasResourceProperties(
      'AWS::Scheduler::Schedule',
      { Name: 'tracks365-x-post', State: 'ENABLED' },
    );
    synth({
      ...baseConfig,
      playlistScheduleEnabled: true,
    }).hasResourceProperties('AWS::Scheduler::Schedule', {
      Name: 'tracks365-x-post',
      State: 'DISABLED',
    });
    synth().hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'tracks365-api-xpost',
      Role: roleArn('xpost'),
      Timeout: 30,
      Environment: Match.objectLike({
        Variables: Match.objectLike({ SSM_PARAMETER_PREFIX: SSM_PREFIX }),
      }),
    });
  });

  it('la Lambda pública lee las credenciales de la app de Spotify desde el prefijo del despliegue', () => {
    synth().hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: FUNCTIONS.http,
      Role: roleArn('http'),
      Timeout: 10,
      Environment: Match.objectLike({
        Variables: Match.objectLike({ SSM_PARAMETER_PREFIX: SSM_PREFIX }),
      }),
    });
  });

  it('acota el timeout de la Lambda de la playlist', () => {
    synth().hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: FUNCTIONS.playlist,
      Timeout: 120,
      Environment: Match.objectLike({
        Variables: Match.objectLike({ SSM_PARAMETER_PREFIX: SSM_PREFIX }),
      }),
    });
  });

  it('no crea ni modifica IAM: usa los roles precreados por la fundación', () => {
    const template = synth();
    for (const type of ['AWS::IAM::Role', 'AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy']) {
      template.resourceCountIs(type, 0);
    }
    const roles = Object.values(template.findResources('AWS::Lambda::Function')).map(
      (fn) => fn.Properties.Role,
    );
    expect(roles.sort()).toEqual(
      (['admin', 'editorial', 'http', 'playlist', 'social', 'xpost'] as const).map(roleArn).sort(),
    );
    template.allResourcesProperties('AWS::Scheduler::Schedule', {
      Target: Match.objectLike({ RoleArn: roleArn('scheduler') }),
    });
  });

  it('usa nombres fijos que coinciden con los permisos de los roles', () => {
    const template = synth();
    template.hasResourceProperties('AWS::DynamoDB::Table', { TableName: TABLE_NAME });
    const names = Object.values(template.findResources('AWS::Lambda::Function'))
      .map((fn) => fn.Properties.FunctionName)
      .sort();
    expect(names).toEqual(Object.values(FUNCTIONS).sort());
    const groups = Object.values(template.findResources('AWS::Logs::LogGroup'))
      .map((group) => group.Properties.LogGroupName)
      .sort();
    expect(groups).toEqual(
      Object.values(FUNCTIONS)
        .map((n) => `/aws/lambda/${n}`)
        .sort(),
    );
  });
});

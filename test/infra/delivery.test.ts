import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { adminDocuments } from '../../infra/admin-documents.ts';
import {
  ACCOUNT,
  BUCKET,
  REGION,
  LOAD_PREFIX,
  TABLE_NAME,
  TABLE_WRITER_ROLES,
  tableResourcePolicy,
  BOUNDARY_GROUPS,
  BOUNDARY_NAMES,
  ceilingPolicy,
  EDITORIAL_WRITE_PARTITIONS,
  EPHEMERIS_PARTITIONS,
  EPHEMERIS_SCAN_PARTITIONS,
  PLAYLIST_WRITE_PARTITIONS,
  foundationCloudformationPolicy,
  foundationPipelinePolicy,
  GITHUB_SUBJECT_PREFIX,
  githubTrust,
  MANAGED_POLICY_MAX_CHARS,
  ROLE_NAMES,
  rolePolicies,
  roleBoundary,
  roleTrust,
  roleArn,
  SPOTIFY_PURGE_PARTITIONS,
  SSM_PARAMETERS,
} from '../../infra/delivery.ts';
import { FoundationStack } from '../../infra/foundation-stack.ts';
import { planItem, type Item as PurgeItem } from '../../src/privacy/purge.ts';
import { legacyItems, NOW } from '../privacy/fixtures.ts';

type Statement = { Action: string[]; Resource: string[]; Condition?: unknown };
const statements = (document: unknown) => (document as { Statement: Statement[] }).Statement;

describe('modelo de entrega', () => {
  it('ningún rol de aplicación o pipeline administra IAM salvo PassRole acotado', () => {
    for (const [name, list] of Object.entries(rolePolicies())) {
      for (const statement of list as Statement[]) {
        for (const action of statement.Action) {
          if (action.startsWith('iam:')) {
            expect(action, name).toBe('iam:PassRole');
            expect(statement.Condition, name).toBeDefined();
          }
        }
        // Solo `logs:DescribeLogGroups` admite comodín (no soporta recurso), acotado por región.
        if (statement.Resource.includes('*')) {
          expect(statement.Action, name).toEqual(['logs:DescribeLogGroups']);
          expect(statement.Condition, name).toBeDefined();
        }
      }
    }
  });

  it('cada ceiling es exactamente la unión de las políticas de su grupo', () => {
    const grants = (list: Statement[]) =>
      new Set(
        list.flatMap(({ Action, Resource, Condition }) =>
          Action.flatMap((action) =>
            Resource.map((resource) => JSON.stringify([action, resource, Condition ?? null])),
          ),
        ),
      );
    const expectedRoles = {
      runtime: ['admin', 'editorial', 'generate', 'http', 'playlist', 'scheduler', 'xpost'],
      distribution: [
        'editorial-loader',
        'meta-secrets',
        'social',
        'social-operator',
        'spotify-purge',
      ],
      delivery: ['execute', 'prepare', 'secrets'],
      deploy: ['cloudformation'],
    };
    expect(BOUNDARY_GROUPS).toEqual(Object.keys(expectedRoles));
    for (const group of BOUNDARY_GROUPS) {
      const groupRoles = ROLE_NAMES.filter((name) =>
        roleBoundary(name).endsWith(`/${BOUNDARY_NAMES[group]}`),
      );
      const union = groupRoles.flatMap((name) => rolePolicies()[name]) as Statement[];
      expect(grants(statements(ceilingPolicy(group)))).toEqual(grants(union));
      expect(groupRoles.sort()).toEqual(expectedRoles[group]);
    }
  });

  it('los documentos administrativos respetan las cuotas de tamaño de IAM', () => {
    const size = (document: unknown) => JSON.stringify(document).length;
    // Política administrada (ceiling) y política inline de un rol, medidas sin espacios.
    for (const group of BOUNDARY_GROUPS) {
      expect(size(ceilingPolicy(group)), group).toBeLessThanOrEqual(MANAGED_POLICY_MAX_CHARS);
    }
    expect(size(foundationCloudformationPolicy(true))).toBeLessThanOrEqual(10240);
    expect(size(foundationCloudformationPolicy())).toBeLessThanOrEqual(10240);
    expect(size(foundationPipelinePolicy())).toBeLessThanOrEqual(10240);
  });

  it('los roles de pipeline solo los asumen entornos de GitHub distintos', () => {
    const subject = (name: 'prepare' | 'execute') =>
      JSON.stringify(rolePolicies()[name]) && roleTrustSubject(name);
    expect(subject('prepare')).toMatch(/@1466117945:environment:plan$/);
    expect(subject('execute')).toMatch(/@1466117945:environment:production$/);
  });

  it('el rol de secretos solo lee y escribe los parámetros exactos, desde el entorno secrets', () => {
    const arn = (name: string) =>
      `arn:aws:ssm:us-east-1:650387442642:parameter/tracks365/spotify/${name}`;
    const ssmArn = (path: string) =>
      `arn:aws:ssm:us-east-1:650387442642:parameter/tracks365/${path}`;
    const [history, readWrite, ...rest] = rolePolicies().secrets as Statement[];
    expect(rest).toEqual([]);
    expect(history!.Action).toEqual(['ssm:GetParameterHistory']);
    // El historial de Threads se consulta desde el rol dedicado a Meta.
    expect(history!.Resource).toEqual([arn('refresh-token')]);
    expect(readWrite!.Action).toEqual(['ssm:GetParameters', 'ssm:PutParameter']);
    expect(readWrite!.Resource).toEqual([
      ...['client-id', 'client-secret', 'refresh-token', 'refresh-token-seed-sha256'].map(arn),
      ...['consumer-key', 'consumer-secret', 'access-token', 'access-token-secret'].map((name) =>
        ssmArn(`x/${name}`),
      ),
    ]);
    expect(trustSubject('secrets')).toMatch(/@1466117945:environment:secrets$/);
  });

  it('todos los roles federados exigen exactamente el subject actual del repositorio por entorno', () => {
    const template = Template.fromStack(new FoundationStack(new App(), 'Foundation'));
    const expected: Record<string, string> = {
      prepare: 'plan',
      execute: 'production',
      secrets: 'secrets',
      'meta-secrets': 'secrets',
      'social-operator': 'foundation',
      'editorial-loader': 'editorial-load',
      'spotify-purge': 'editorial-load',
    };
    const federated = Object.values(template.findResources('AWS::IAM::Role')).filter((role) =>
      JSON.stringify(role.Properties.AssumeRolePolicyDocument).includes(
        'sts:AssumeRoleWithWebIdentity',
      ),
    );
    expect(federated).toHaveLength(Object.keys(expected).length);
    const subjects = federated.map((role) => {
      const [statement] = role.Properties.AssumeRolePolicyDocument.Statement;
      expect(statement.Condition).toEqual({
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          'token.actions.githubusercontent.com:sub': expect.stringMatching(
            /^repo:[^*?]+:environment:[a-z-]+$/,
          ),
        },
      });
      return statement.Condition.StringEquals['token.actions.githubusercontent.com:sub'] as string;
    });
    expect(subjects.sort()).toEqual(
      Object.values(expected)
        .map(
          (environment) =>
            `repo:matigaleanodev@99203645/daywave-api@1466117945:environment:${environment}`,
        )
        .sort(),
    );
    // La trust del pipeline de fundación (rol manual) usa el mismo prefijo.
    expect(trustSubject('foundation')).toBe(
      'repo:matigaleanodev@99203645/daywave-api@1466117945:environment:foundation',
    );
    expect(GITHUB_SUBJECT_PREFIX).toBe('repo:matigaleanodev@99203645/daywave-api@1466117945');
    expect(JSON.stringify([...subjects, trustSubject('foundation')])).not.toContain('365-tracks');
  });

  it('la fundación crea solo roles bajo boundary y un bucket privado retenido', () => {
    const template = Template.fromStack(new FoundationStack(new App(), 'Foundation'));
    const roles = template.findResources('AWS::IAM::Role');
    expect(Object.keys(roles)).toHaveLength(ROLE_NAMES.length);
    for (const name of ROLE_NAMES) {
      const role = Object.values(roles).find(
        ({ Properties }) => Properties.RoleName === `tracks365-${name}`,
      );
      expect(role?.Properties.RoleName).toBe(`tracks365-${name}`);
      expect(role?.Properties.PermissionsBoundary).toBe(roleBoundary(name));
      expect(role?.Properties.AssumeRolePolicyDocument).toEqual(roleTrust(name));
    }
    template.hasResource('AWS::S3::Bucket', {
      Properties: {
        BucketName: BUCKET,
        PublicAccessBlockConfiguration: { BlockPublicPolicy: true, RestrictPublicBuckets: true },
      },
      DeletionPolicy: 'Retain',
    });
    expect(JSON.stringify(template.toJSON()).length).toBeLessThan(51_200);
  });

  it('el workflow de fundación envía la plantilla compactada que mide el límite de CloudFormation', () => {
    const workflow = readFileSync(
      fileURLToPath(new URL('../../.github/workflows/foundation.yml', import.meta.url)),
      'utf8',
    );
    // --template-body admite 51200 bytes: la plantilla con sangría de CDK ya no entra.
    expect(workflow).toContain(
      'jq -c . cdk.foundation.out/Tracks365Foundation.template.json > foundation-template.json',
    );
    expect(workflow).toContain('test "$(wc -c < foundation-template.json)" -le 51200');
    expect(workflow).toContain('--template-body file://foundation-template.json');
    expect(workflow).not.toContain('--template-body file://cdk.foundation.out');
  });

  it('CloudFormation queda limitado a la boundary autorizada para cada rol', () => {
    const final = statements(foundationCloudformationPolicy());
    const transition = statements(foundationCloudformationPolicy(true));
    const boundaryGrants = final.filter(({ Action }) =>
      Action.some((action) =>
        /^(?:\*|iam:.*[?*]|iam:CreateRole|iam:PutRolePermissionsBoundary)$/i.test(action),
      ),
    );
    const expectedGrants = BOUNDARY_GROUPS.map((group) => {
      const roles = ROLE_NAMES.filter((name) =>
        roleBoundary(name).endsWith('/tracks365-' + group + '-ceiling'),
      );
      return {
        Effect: 'Allow',
        Action: ['iam:CreateRole', 'iam:PutRolePermissionsBoundary'],
        Resource: roles.map(roleArn),
        Condition: { StringEquals: { 'iam:PermissionsBoundary': roleBoundary(roles[0]!) } },
      };
    });
    expect(boundaryGrants).toHaveLength(expectedGrants.length);
    expect(boundaryGrants).toEqual(expect.arrayContaining(expectedGrants));
    expect(transition).toEqual(expect.arrayContaining(final));
    expect(
      transition.filter(
        (statement) =>
          !final.some((candidate) => JSON.stringify(candidate) === JSON.stringify(statement)),
      ),
    ).toEqual([
      {
        Effect: 'Allow',
        Action: ['iam:PutRolePermissionsBoundary'],
        // Los roles de la época de la boundary única: ni `xpost` ni `social` existían.
        Resource: [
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
        ].map(roleArn),
        Condition: {
          StringEquals: {
            'iam:PermissionsBoundary': 'arn:aws:iam::650387442642:policy/tracks365-ceiling',
          },
        },
      },
      {
        // Sesión 10: el rol de CloudFormation pasa de la boundary de entrega a `deploy`; el rollback
        // de la fundación puede devolverlo a la anterior mientras dure la transición.
        Effect: 'Allow',
        Action: ['iam:PutRolePermissionsBoundary'],
        Resource: [roleArn('cloudformation')],
        Condition: {
          StringEquals: {
            'iam:PermissionsBoundary':
              'arn:aws:iam::650387442642:policy/tracks365-delivery-ceiling',
          },
        },
      },
    ]);
    expect(
      statements(foundationPipelinePolicy()).some((s) => s.Action.includes('iam:CreateRole')),
    ).toBe(false);
  });

  it('acota la configuración asíncrona de Lambda a las versiones editorial y social del Scheduler', () => {
    const actions = [
      'lambda:PutFunctionEventInvokeConfig',
      'lambda:GetFunctionEventInvokeConfig',
      'lambda:UpdateFunctionEventInvokeConfig',
      'lambda:DeleteFunctionEventInvokeConfig',
    ];
    const grants = (rolePolicies().cloudformation as Statement[]).filter((grant) =>
      grant.Action.some((action) => actions.includes(action)),
    );
    expect(grants).toEqual([
      expect.objectContaining({
        Action: actions,
        Resource: [
          'arn:aws:lambda:us-east-1:650387442642:function:tracks365-api-editorial:$LATEST',
          'arn:aws:lambda:us-east-1:650387442642:function:tracks365-api-social:$LATEST',
        ],
      }),
    ]);
  });

  it('CloudFormation tiene lo que el proveedor de AWS::SNS::Topic usa para crear y leer', () => {
    const granted = (rolePolicies().cloudformation as unknown as Statement[])
      .filter(({ Resource }) => Resource.some((r) => r.endsWith(':tracks365-editorial-alerts')))
      .flatMap(({ Action }) => Action);
    // Handlers create, read y delete del esquema del registro (sin suscripciones en el stack).
    for (const action of [
      'sns:CreateTopic',
      'sns:TagResource',
      'sns:GetTopicAttributes',
      'sns:PutDataProtectionPolicy',
      'sns:ListTagsForResource',
      'sns:ListSubscriptionsByTopic',
      'sns:GetDataProtectionPolicy',
      'sns:DeleteTopic',
    ]) {
      expect(granted).toContain(action);
    }
  });

  it('el boundary de ejecución carece de operaciones de entrega y administración', () => {
    // La distribución solo suma s3:GetObject/PutObject sobre su prefijo de imágenes (ver social.test.ts).
    const distribution = statements(ceilingPolicy('distribution')).flatMap((s) => s.Action);
    expect(
      distribution.some((action) => /^(iam|cloudformation|scheduler|lambda|sts):/.test(action)),
    ).toBe(false);
    const actions = statements(ceilingPolicy('runtime')).flatMap((s) => s.Action);
    expect(actions).not.toContain('sts:AssumeRole');
    expect(actions).not.toContain('sts:AssumeRoleWithWebIdentity');
    expect(actions.some((action) => /^(iam|cloudformation|s3|scheduler):/.test(action))).toBe(
      false,
    );
    expect(actions.filter((action) => action.startsWith('lambda:'))).toEqual([
      'lambda:InvokeFunction',
    ]);
  });

  it('el rol del bot solo modifica su partición y requiere la clave de partición', () => {
    const dynamo = (rolePolicies().xpost as Statement[]).filter((s) =>
      s.Action.some((action) => action.startsWith('dynamodb:')),
    );
    const table = 'arn:aws:dynamodb:us-east-1:650387442642:table/tracks365-tracks';
    expect(dynamo).toEqual([
      {
        Effect: 'Allow',
        Action: ['dynamodb:GetItem'],
        Resource: [table],
        Condition: {
          'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['TRACK', 'xpost'] },
          Null: { 'dynamodb:LeadingKeys': 'false' },
        },
      },
      {
        Effect: 'Allow',
        Action: ['dynamodb:UpdateItem'],
        Resource: [table],
        Condition: {
          'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['xpost'] },
          Null: { 'dynamodb:LeadingKeys': 'false' },
        },
      },
    ]);
  });

  it('la API pública solo lee proyecciones y lo propio para reproducir, y nadie escribe particiones editoriales', () => {
    const roles = rolePolicies() as Record<string, (Statement & { Condition?: unknown })[]>;
    const dynamo = (name: string) =>
      (roles[name] ?? []).filter((s) => s.Action.some((a) => a.startsWith('dynamodb:')));
    expect(dynamo('http').map((s) => [s.Action, s.Condition])).toEqual([
      [
        ['dynamodb:GetItem', 'dynamodb:Query'],
        {
          'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['TRACK', 'EXTRA'] },
          Null: { 'dynamodb:LeadingKeys': 'false' },
        },
      ],
      // Reproducción bajo demanda: obra, artista y enlace propio, de a un ítem (sin Query).
      [
        ['dynamodb:GetItem'],
        {
          'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['WORK', 'CATART', 'LINK'] },
          Null: { 'dynamodb:LeadingKeys': 'false' },
        },
      ],
    ]);
    // Solo las credenciales de la app (Client Credentials): ni el refresh token ni OpenAI.
    const ssm = (roles.http ?? []).filter((s) => s.Action.some((a) => a.startsWith('ssm:')));
    expect(ssm.map((s) => s.Action)).toEqual([['ssm:GetParameters']]);
    expect(ssm.flatMap((s) => s.Resource)).toEqual(
      [SSM_PARAMETERS.spotifyClientId, SSM_PARAMETERS.spotifyClientSecret].map(
        (name) => `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${name}`,
      ),
    );
    expect(dynamo('generate').flatMap((s) => s.Action)).toContain('dynamodb:ConditionCheckItem');
    // La vía antigua ya no escribe: ni la reposición heredada ni cualquier otra acción de escritura.
    expect(dynamo('generate').flatMap((s) => s.Action)).not.toContain('dynamodb:PutItem');
    // Solo la operación editorial (API protegida y tick) borra, y solo en sus particiones.
    const { admin, editorial, ...rest } = roles;
    // Además del cargador, solo la limpieza temporal de Spotify borra (reservas legadas `id#…`) y
    // recorre la tabla; sus permisos se prueban aparte.
    const { 'spotify-purge': purge, ...unpurged } = roles;
    const others = Object.fromEntries(
      Object.entries(rest).filter(
        ([name]) => !['editorial-loader', 'spotify-purge'].includes(name),
      ),
    );
    expect(JSON.stringify(others)).not.toContain('dynamodb:DeleteItem');
    expect(JSON.stringify(unpurged)).not.toContain('dynamodb:Scan');
    expect(JSON.stringify(purge)).toContain('dynamodb:Scan');
    const deleteKeys = (name: string) =>
      dynamo(name).filter((statement) => statement.Action.includes('dynamodb:DeleteItem'));
    expect(deleteKeys('editorial')[0]?.Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [...EDITORIAL_WRITE_PARTITIONS] },
      Null: { 'dynamodb:LeadingKeys': 'false' },
    });
    expect(deleteKeys('admin')[0]?.Condition).toEqual({
      'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['TRACK', 'CLAIM', 'EPH'] },
      Null: { 'dynamodb:LeadingKeys': 'false' },
    });
    const adminWrites = dynamo('admin').filter((statement) =>
      statement.Action.includes('dynamodb:PutItem'),
    );
    expect(adminWrites).toHaveLength(1);
    expect(JSON.stringify(adminWrites)).not.toMatch(/"CONFIG"|"JOB"|"ALERT"|"OUTBOX"/);
    // El catálogo canónico (obra, artista y referencias) solo lo escribe la API protegida.
    const adminKeys = (adminWrites[0]?.Condition as Record<string, Record<string, string[]>>)[
      'ForAllValues:StringLike'
    ]!['dynamodb:LeadingKeys'];
    expect(adminKeys).toEqual(expect.arrayContaining(['WORK', 'CATART', 'XREF']));
    expect(JSON.stringify(deleteKeys('admin'))).not.toMatch(/"WORK"|"CATART"|"XREF"/);
    // La API protegida no lee secretos; el tick solo lee las credenciales de la app de Spotify.
    expect(JSON.stringify(admin)).not.toContain('ssm:');
    expect(JSON.stringify(editorial)).not.toMatch(/refresh-token|\/x\//);
    // El curador autónomo del tick lee OpenAI, y solo eso.
    expect(JSON.stringify(editorial)).toContain('/tracks365/openai/api-key');
    expect(EDITORIAL_WRITE_PARTITIONS).not.toContain('WORK');
    // La API pública no ve particiones editoriales: sigue con GetItem/Query sobre TRACK y EXTRA.
    expect(JSON.stringify(roles.http)).not.toContain('PutItem');
  });

  it('extraordinarias: la API pública las lee, solo la API protegida las crea y ningún job las escribe', () => {
    const roles = rolePolicies() as Record<string, (Statement & { Condition?: unknown })[]>;
    const dynamo = (name: string) =>
      (roles[name] ?? []).filter((s) => s.Action.some((a) => a.startsWith('dynamodb:')));
    const writesTo = (name: string, partition: string) =>
      dynamo(name)
        .filter((s) =>
          s.Action.some((a) =>
            ['dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:UpdateItem'].includes(a),
          ),
        )
        .some((s) => JSON.stringify(s.Condition ?? null).includes(`"${partition}"`));
    // La Lambda pública lee la proyección extraordinaria, sin escribir nada.
    expect(JSON.stringify(dynamo('http'))).toContain('"EXTRA"');
    expect(writesTo('http', 'EXTRA')).toBe(false);
    // Solo la API protegida (pedido explícito de Mati, D-12) crea extraordinarias, sin borrarlas.
    expect(writesTo('admin', 'EXTRA')).toBe(true);
    const adminDeletes = dynamo('admin').filter((s) => s.Action.includes('dynamodb:DeleteItem'));
    expect(JSON.stringify(adminDeletes)).not.toContain('"EXTRA"');
    // El tick editorial nunca crea extraordinarias; solo las lee para D-1 y D-2 al asignar.
    expect(EDITORIAL_WRITE_PARTITIONS).not.toContain('EXTRA');
    expect(writesTo('editorial', 'EXTRA')).toBe(false);
    const editorialReads = dynamo('editorial').filter((s) => s.Action.includes('dynamodb:Query'));
    expect(JSON.stringify(editorialReads)).toContain('"EXTRA"');
    expect(JSON.stringify(roles.xpost)).not.toContain('EXTRA');
    // La playlist lee la tabla pero escribe solo su estado y su candado, siempre acotado.
    const playlistWrites = dynamo('playlist').filter((s) =>
      s.Action.some((a) =>
        ['dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:UpdateItem'].includes(a),
      ),
    );
    expect(playlistWrites.length).toBeGreaterThan(0);
    for (const statement of playlistWrites) {
      expect(statement.Condition).toEqual({
        'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [...PLAYLIST_WRITE_PARTITIONS] },
        Null: { 'dynamodb:LeadingKeys': 'false' },
      });
    }
    expect(PLAYLIST_WRITE_PARTITIONS).not.toContain('EXTRA');
  });

  it('efemérides: el tick y la API protegida las escriben; la API pública y los otros jobs no las ven', () => {
    const roles = rolePolicies() as Record<string, (Statement & { Condition?: unknown })[]>;
    const dynamo = (name: string) =>
      (roles[name] ?? []).filter((s) => s.Action.some((a) => a.startsWith('dynamodb:')));
    const keysOf = (name: string, action: string) =>
      dynamo(name)
        .filter((s) => s.Action.includes(action))
        .flatMap((s) => {
          const condition = (s.Condition ?? {}) as Record<string, Record<string, string[]>>;
          return Object.values(condition).flatMap((c) => c['dynamodb:LeadingKeys'] ?? []);
        });
    expect(EPHEMERIS_PARTITIONS).toEqual(['EPH', 'EPHID']);
    expect(EPHEMERIS_SCAN_PARTITIONS).toEqual(['EPHSCAN']);
    // Tick: recopilación mensual y reverificación (registros, guardián de identidad y marcas).
    expect(EDITORIAL_WRITE_PARTITIONS).toEqual(
      expect.arrayContaining(['EPH', 'EPHID', 'EPHSCAN', 'JOB', 'DAY', 'EVENT#*', 'REQ']),
    );
    for (const action of ['dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:GetItem']) {
      expect(keysOf('editorial', action)).toEqual(
        expect.arrayContaining(['EPH', 'EPHID', 'EPHSCAN']),
      );
    }
    // El curador autónomo da de alta obras en el catálogo canónico; nunca escribe extraordinarias.
    expect(keysOf('editorial', 'dynamodb:PutItem')).toEqual(
      expect.arrayContaining(['WORK', 'CATART', 'XREF']),
    );
    expect(keysOf('editorial', 'dynamodb:PutItem')).not.toContain('EXTRA');
    // API protegida: registro manual, verificación, rechazo, prioridad y corrección de fecha
    // (la clave cambia: borra EPH y escribe la nueva en la misma transacción). No toca EPHSCAN.
    expect(keysOf('admin', 'dynamodb:PutItem')).toEqual(expect.arrayContaining(['EPH', 'EPHID']));
    expect(keysOf('admin', 'dynamodb:DeleteItem')).toContain('EPH');
    expect(keysOf('admin', 'dynamodb:DeleteItem')).not.toContain('EPHID');
    expect(JSON.stringify(dynamo('admin'))).not.toContain('"EPHSCAN"');
    // La Lambda pública no ve ninguna partición de efemérides ni la planificación futura.
    expect(JSON.stringify(roles.http)).not.toMatch(/"EPH|"DAY"|"JOB"/);
    // Ningún otro job escribe efemérides. `generate` (reposición heredada, Scheduler apagado)
    // conserva su PutItem sin condición de partición: es previo a esta sesión.
    for (const name of ['playlist', 'xpost']) {
      const writes = dynamo(name).filter((s) =>
        s.Action.some((a) =>
          ['dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:UpdateItem'].includes(a),
        ),
      );
      for (const statement of writes) expect(statement.Condition, name).toBeDefined();
      expect(JSON.stringify(writes), name).not.toContain('"EPH');
    }
  });

  it('los documentos de administración versionados están al día (npm run admin:policies)', () => {
    for (const [name, document] of Object.entries(adminDocuments())) {
      const file = fileURLToPath(new URL(`../../deploy/admin/${name}`, import.meta.url));
      expect(JSON.parse(readFileSync(file, 'utf8')), name).toEqual(document);
    }
  });
});

function roleTrustSubject(name: 'prepare' | 'execute'): string {
  return trustSubject(name === 'prepare' ? 'plan' : 'production');
}

function trustSubject(environment: string): string {
  const trust = githubTrust(environment) as {
    Statement: { Condition: { StringEquals: Record<string, string> } }[];
  };
  return trust.Statement[0]!.Condition.StringEquals['token.actions.githubusercontent.com:sub']!;
}

describe('aislamiento de la tabla y cargador editorial', () => {
  type Stmt = { Effect: string; Action: string[]; Resource: string[]; Condition?: unknown };
  const writeActions = ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'];

  it('la resource policy solo deja escribir ítems a los roles del proyecto', () => {
    const [writes, administration] = (tableResourcePolicy() as unknown as { Statement: Stmt[] })
      .Statement as [Stmt, Stmt];
    expect(writes.Effect).toBe('Deny');
    expect(writes.Resource).toEqual([
      `arn:aws:dynamodb:us-east-1:650387442642:table/${TABLE_NAME}`,
    ]);
    expect(writes.Action).toEqual(
      expect.arrayContaining([
        ...writeActions,
        'dynamodb:BatchWriteItem',
        'dynamodb:PartiQLInsert',
        'dynamodb:PartiQLUpdate',
        'dynamodb:PartiQLDelete',
      ]),
    );
    const allowed = (writes.Condition as { ArnNotEquals: { 'aws:PrincipalArn': string[] } })
      .ArnNotEquals['aws:PrincipalArn'];
    expect([...allowed].sort()).toEqual([...TABLE_WRITER_ROLES].map(roleArn).sort());
    expect(allowed).not.toContain(roleArn('generate'));
    expect(allowed.some((arn) => arn.includes('*') || arn.includes('AWSReservedSSO'))).toBe(false);
    // Los roles que escriben en la tabla son exactamente los exceptuados: ninguno queda bloqueado.
    for (const role of ROLE_NAMES) {
      const writesTable = (rolePolicies()[role] as unknown as Stmt[]).some(
        (s) =>
          s.Resource.some((r) => r.includes(`table/${TABLE_NAME}`)) &&
          s.Action.some((a) => writeActions.includes(a)),
      );
      expect((TABLE_WRITER_ROLES as readonly string[]).includes(role), role).toBe(writesTable);
    }
    expect(
      (administration.Condition as { ArnNotEquals: Record<string, string[]> }).ArnNotEquals[
        'aws:PrincipalArn'
      ],
    ).toEqual([roleArn('cloudformation')]);
  });

  it('el cargador solo lee insumos privados y escribe las particiones del modelo', () => {
    const statements = rolePolicies()['editorial-loader'] as unknown as Stmt[];
    const actions = statements.flatMap((s) => s.Action);
    expect(actions).not.toContain('dynamodb:UpdateItem');
    expect(actions).not.toContain('dynamodb:Scan');
    expect(actions.some((a) => /^(ssm|iam|sts|lambda|scheduler|sns):/.test(a))).toBe(false);
    const s3 = statements.filter((s) => s.Action.some((a) => a.startsWith('s3:')));
    expect(s3.flatMap((s) => s.Resource)).toEqual([`arn:aws:s3:::${BUCKET}/${LOAD_PREFIX}*`]);
    expect(roleTrust('editorial-loader')).toEqual(githubTrust('editorial-load'));
  });

  it('el cargador alcanza para tick status|enable|disable y alerts resolve desde editorial-load', () => {
    const statements = rolePolicies()['editorial-loader'] as unknown as Stmt[];
    const keys = (action: string) =>
      statements
        .filter((s) => s.Action.includes(action))
        .flatMap((s) => {
          const condition = s.Condition as Record<string, Record<string, string[]>>;
          return condition['ForAllValues:StringLike']!['dynamodb:LeadingKeys']!;
        });
    // tick.ts lee CONFIG (modelo y tick) y JOB (candado y último tick) y escribe CONFIG; alerts.ts
    // lee y escribe ALERT. Las escrituras van en TransactWriteItems (Put condicional).
    expect(keys('dynamodb:GetItem')).toEqual(expect.arrayContaining(['CONFIG', 'JOB', 'ALERT']));
    expect(keys('dynamodb:PutItem')).toEqual(expect.arrayContaining(['CONFIG', 'ALERT']));
  });

  it('la tabla sintetizada lleva protección contra eliminación y la resource policy', () => {
    // Cubierto en stack.test.ts con la plantilla completa; aquí solo el contrato del documento.
    expect(JSON.stringify(tableResourcePolicy())).toContain('DenyItemWritesOutsideProjectRoles');
  });
});

describe('limpieza de datos de Spotify (rol temporal del estreno)', () => {
  type Stmt = { Action: string[]; Resource: string[]; Condition?: Record<string, unknown> };
  const table = `arn:aws:dynamodb:us-east-1:650387442642:table/${TABLE_NAME}`;
  const purge = () => rolePolicies()['spotify-purge'] as unknown as Stmt[];
  const keysFor = (action: string) =>
    purge()
      .filter((s) => s.Action.includes(action))
      .flatMap((s) => {
        const like = s.Condition?.['ForAllValues:StringLike'] as Record<string, string[]>;
        expect(s.Condition?.Null).toEqual({ 'dynamodb:LeadingKeys': 'false' });
        return like['dynamodb:LeadingKeys']!;
      });

  it('lo asume solo el entorno editorial-load, bajo la boundary de distribución, y escribe la tabla', () => {
    expect(roleTrust('spotify-purge')).toEqual(githubTrust('editorial-load'));
    expect(roleBoundary('spotify-purge')).toBe(
      'arn:aws:iam::650387442642:policy/tracks365-distribution-ceiling',
    );
    expect(TABLE_WRITER_ROLES).toContain('spotify-purge');
  });

  it('tiene exactamente lo que usa la limpieza: Scan, escrituras por partición y el backup previo', () => {
    const grants = purge().flatMap((s) => s.Action.map((action) => [action, s.Resource] as const));
    expect(new Set(grants.map(([action]) => action))).toEqual(
      new Set([
        'dynamodb:Scan',
        'dynamodb:GetItem',
        'dynamodb:UpdateItem',
        'dynamodb:PutItem',
        'dynamodb:DeleteItem',
        'dynamodb:CreateBackup',
        'dynamodb:DescribeBackup',
        's3:GetObject',
        's3:PutObject',
      ]),
    );
    for (const [action, resources] of grants) {
      if (action === 'dynamodb:DescribeBackup') expect(resources).toEqual([`${table}/backup/*`]);
      else if (action.startsWith('dynamodb:')) expect(resources, action).toEqual([table]);
    }
    // Ni Query, ni lotes, ni transacciones, ni Parameter Store, ni otros servicios.
    expect(JSON.stringify(purge())).not.toMatch(
      /ssm:|sns:|iam:|sts:|lambda:|BatchWriteItem|ConditionCheckItem|Query|PartiQL/,
    );
    expect(keysFor('dynamodb:UpdateItem')).toEqual([...SPOTIFY_PURGE_PARTITIONS.update]);
    expect(keysFor('dynamodb:PutItem')).toEqual([...SPOTIFY_PURGE_PARTITIONS.put]);
    expect(keysFor('dynamodb:DeleteItem')).toEqual([...SPOTIFY_PURGE_PARTITIONS.delete]);
    expect(keysFor('dynamodb:GetItem').sort()).toEqual(
      Object.values(SPOTIFY_PURGE_PARTITIONS).flat().sort(),
    );
    // Insumos e informes: solo el archivo de identificaciones y sus propios informes.
    const s3 = purge().filter((s) => s.Action.some((a) => a.startsWith('s3:')));
    expect(s3.map((s) => [s.Action, s.Resource])).toEqual([
      [['s3:GetObject'], [`arn:aws:s3:::${BUCKET}/${LOAD_PREFIX}*/identificaciones.json`]],
      [['s3:PutObject'], [`arn:aws:s3:::${BUCKET}/${LOAD_PREFIX}*/informes/spotify-purge-*`]],
    ]);
  });

  it('cada corrección que planifica la limpieza cae en una partición que el rol puede escribir', () => {
    const allowedFor = { put: 'put', remove: 'update', delete: 'delete' } as const;
    const matches = (pk: string, patterns: readonly string[]) =>
      patterns.some((pattern) =>
        pattern.endsWith('*') ? pk.startsWith(pattern.slice(0, -1)) : pk === pattern,
      );
    let fixes = 0;
    for (const item of legacyItems as unknown as PurgeItem[]) {
      const plan = planItem(item, NOW.toISOString());
      if (plan.kind !== 'fix') continue;
      fixes += 1;
      const pk = plan.write.type === 'put' ? plan.write.item.pk : plan.write.key.pk;
      expect(matches(pk, SPOTIFY_PURGE_PARTITIONS[allowedFor[plan.write.type]]), pk).toBe(true);
    }
    expect(fixes).toBeGreaterThanOrEqual(8);
  });
});

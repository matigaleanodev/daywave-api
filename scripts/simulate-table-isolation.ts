// Prueba de solo lectura (simulador de IAM) de la resource policy de la tabla contra las identidades
// reales y los permisos propuestos de cada rol del proyecto. No crea ni cambia nada en AWS.
//   AWS_PROFILE=observer node scripts/simulate-table-isolation.ts
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ACCOUNT,
  REGION,
  ROLE_NAMES,
  TABLE_NAME,
  TABLE_WRITER_ROLES,
  roleArn,
  rolePolicies,
  tableResourcePolicy,
} from '../infra/delivery.ts';

const table = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLE_NAME}`;
const dir = mkdtempSync(path.join(tmpdir(), 'isolation-'));
const file = (name: string, value: unknown) => {
  const target = path.join(dir, name);
  writeFileSync(target, JSON.stringify(value));
  return `file://${target}`;
};
const aws = (args: string[]) =>
  JSON.parse(
    execFileSync('aws', [...args, '--region', REGION, '--output', 'json'], { encoding: 'utf8' }),
  ) as { EvaluationResults: { EvalActionName: string; EvalDecision: string }[] };

const writes = [
  'dynamodb:PutItem',
  'dynamodb:UpdateItem',
  'dynamodb:DeleteItem',
  'dynamodb:BatchWriteItem',
  'dynamodb:PartiQLInsert',
  'dynamodb:PartiQLUpdate',
  'dynamodb:PartiQLDelete',
];
const resourcePolicy = file('resource-policy.json', tableResourcePolicy());
const failures: string[] = [];
const expect = (
  who: string,
  results: { EvalActionName: string; EvalDecision: string }[],
  writer: boolean,
) => {
  for (const { EvalActionName, EvalDecision } of results) {
    const allowed = EvalDecision === 'allowed';
    if (!writer && allowed) failures.push(`${who}: ${EvalActionName} permitido`);
    console.log(`${who.padEnd(34)} ${EvalActionName.padEnd(26)} ${EvalDecision}`);
  }
};

// 1. Identidades reales que hoy escriben (con sus permisos vigentes) y el rol heredado.
for (const [who, arn] of [
  ['SSO Architect', undefined],
  ['SSO HighLord', undefined],
  ['tracks365-generate (vigente)', roleArn('generate')],
] as const) {
  const source =
    arn ??
    execFileSync(
      'aws',
      [
        'iam',
        'list-roles',
        '--query',
        `Roles[?contains(RoleName,'${who.split(' ')[1]}')&&contains(RoleName,'AWSReservedSSO')].Arn | [0]`,
        '--output',
        'text',
      ],
      { encoding: 'utf8' },
    ).trim();
  const { EvaluationResults } = aws([
    'iam',
    'simulate-principal-policy',
    '--policy-source-arn',
    source,
    '--action-names',
    ...writes.slice(0, 3),
    '--resource-arns',
    table,
    '--resource-policy',
    resourcePolicy,
  ]);
  expect(who, EvaluationResults, false);
}

// 2. Cada rol del proyecto con los permisos propuestos: solo los escritores declarados escriben.
// Acción y partición representativas de cada escritor (los demás roles se prueban con ENTRY).
const probe: Record<string, [string, string]> = {
  playlist: ['dynamodb:PutItem', 'PLAYLIST'],
  xpost: ['dynamodb:UpdateItem', 'xpost'],
  social: ['dynamodb:UpdateItem', 'DIST'],
  'social-operator': ['dynamodb:UpdateItem', 'DISTPRE'],
  'spotify-purge': ['dynamodb:UpdateItem', 'TRACK'],
};
for (const role of ROLE_NAMES) {
  const [action, key] = probe[role] ?? ['dynamodb:PutItem', 'ENTRY'];
  const { EvaluationResults } = aws([
    'iam',
    'simulate-custom-policy',
    '--policy-input-list',
    JSON.stringify({ Version: '2012-10-17', Statement: rolePolicies()[role] }),
    '--caller-arn',
    roleArn(role),
    '--action-names',
    action,
    '--resource-arns',
    table,
    '--context-entries',
    `ContextKeyName=dynamodb:LeadingKeys,ContextKeyValues=${key},ContextKeyType=stringList`,
    '--resource-policy',
    resourcePolicy,
  ]);
  const writer = (TABLE_WRITER_ROLES as readonly string[]).includes(role);
  const decision = EvaluationResults[0]?.EvalDecision;
  console.log(`${`proyecto/${role}`.padEnd(34)} ${action} (${key}) ${decision}`);
  if (writer && decision !== 'allowed')
    failures.push(`${role}: un escritor declarado no puede escribir`);
  if (!writer && decision === 'allowed') failures.push(`${role}: escribe sin estar declarado`);
}

if (failures.length > 0) {
  console.error(`\nFALLA:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log('\nOK: ninguna identidad fuera de los escritores declarados puede escribir ítems.');

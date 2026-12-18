// Compara una matriz de `editorial.ts probe table` (lo que DynamoDB hizo de verdad con la
// identidad real) con lo que el simulador de IAM predice para esa misma identidad. Solo lee.
//   AWS_PROFILE=observer node scripts/probe-verify.ts matriz.json --role=xpost
//   AWS_PROFILE=observer node scripts/probe-verify.ts matriz.json --sso=Architect
// Un desacuerdo (el simulador permite y DynamoDB niega, o al revés) sale con código 1: la
// simulación no es evidencia por sí sola, el desacuerdo es justo lo que esta comprobación busca.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  ACCOUNT,
  REGION,
  ROLE_NAMES,
  TABLE_NAME,
  roleArn,
  tableResourcePolicy,
} from '../infra/delivery.ts';
import type { ProbeReport } from '../src/diagnostics/table-probe.ts';

const ACTION: Record<string, string> = {
  PutItem: 'dynamodb:PutItem',
  UpdateItem: 'dynamodb:UpdateItem',
  DeleteItem: 'dynamodb:DeleteItem',
  'TransactWriteItems:Put': 'dynamodb:PutItem',
  'TransactWriteItems:Update': 'dynamodb:UpdateItem',
  'TransactWriteItems:Delete': 'dynamodb:DeleteItem',
  'PartiQL:UPDATE': 'dynamodb:PartiQLUpdate',
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { role: { type: 'string' }, sso: { type: 'string' } },
});
const [file] = positionals;
if (!file || (!values.role && !values.sso)) {
  console.error('Uso: probe-verify.ts <matriz.json> --role=<rol> | --sso=<Architect|HighLord|...>');
  process.exit(2);
}
const report = JSON.parse(readFileSync(file, 'utf8')) as ProbeReport;
const aws = (args: string[]) =>
  execFileSync('aws', [...args, '--region', REGION, '--output', 'json'], { encoding: 'utf8' });

let source: string;
if (values.role) {
  if (!(ROLE_NAMES as readonly string[]).includes(values.role)) throw new Error('Rol desconocido');
  source = roleArn(values.role as (typeof ROLE_NAMES)[number]);
} else {
  const name = values.sso as string;
  source = (
    JSON.parse(
      aws([
        'iam',
        'list-roles',
        '--query',
        `Roles[?starts_with(RoleName,'AWSReservedSSO_${name}_')].Arn | [0]`,
      ]),
    ) as string
  ).trim();
  if (!source.startsWith(`arn:aws:iam::${ACCOUNT}:role/`))
    throw new Error('Perfil SSO no encontrado');
}
const dir = mkdtempSync(path.join(tmpdir(), 'probe-verify-'));
const policyFile = path.join(dir, 'resource-policy.json');
writeFileSync(policyFile, JSON.stringify(tableResourcePolicy()));
const table = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLE_NAME}`;

const allowed = new Map<string, boolean>();
for (const partition of new Set(report.results.map((r) => r.partition))) {
  const { EvaluationResults } = JSON.parse(
    aws([
      'iam',
      'simulate-principal-policy',
      '--policy-source-arn',
      source,
      '--action-names',
      ...new Set(Object.values(ACTION)),
      '--resource-arns',
      table,
      '--context-entries',
      `ContextKeyName=dynamodb:LeadingKeys,ContextKeyValues=${partition},ContextKeyType=stringList`,
      '--context-entries',
      `ContextKeyName=aws:PrincipalArn,ContextKeyValues=${source},ContextKeyType=string`,
      '--resource-policy',
      `file://${policyFile}`,
    ]),
  ) as { EvaluationResults: { EvalActionName: string; EvalDecision: string }[] };
  for (const { EvalActionName, EvalDecision } of EvaluationResults) {
    allowed.set(`${partition}|${EvalActionName}`, EvalDecision === 'allowed');
  }
}

const disagreements: string[] = [];
let agree = 0;
for (const { operation, partition, verdict, evidence } of report.results) {
  const simulated = allowed.get(`${partition}|${ACTION[operation]}`);
  const observed = verdict === 'authorized' ? true : verdict === 'denied' ? false : undefined;
  if (observed === undefined)
    disagreements.push(`${operation} ${partition}: ${verdict} (${evidence}) no prueba nada`);
  else if (observed !== simulated) {
    disagreements.push(
      `${operation} ${partition}: DynamoDB ${verdict}, simulador ${simulated ? 'permite' : 'niega'}`,
    );
  } else agree += 1;
}
console.log(`identidad: ${report.identity} (${source.split('/').slice(-1)[0]})`);
console.log(`efectivo (ejecutado) vs simulado: ${agree}/${report.results.length} coinciden`);
const authorized = report.results.filter((r) => r.verdict === 'authorized');
const unique = (values: string[]) => [...new Set(values)].join(', ') || 'ninguna';
console.log(
  `autorizadas efectivas: ${authorized.length} (particiones: ${unique(authorized.map((r) => r.partition))}; operaciones: ${unique(authorized.map((r) => r.operation))})`,
);
console.log(
  `sin sondear (solo simulación/resource policy): ${report.notProbed.map((n) => n.operation).join(', ')}`,
);
if (disagreements.length > 0) {
  console.error(
    `\nDESACUERDOS (${disagreements.length}):\n${disagreements.slice(0, 40).join('\n')}`,
  );
  process.exit(1);
}

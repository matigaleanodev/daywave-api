// Argumentos de `aws iam simulate-principal-policy` para una partición de la tabla.
// `--context-entries` es una lista: repetir la opción NO acumula, la última reemplaza a las
// anteriores y el simulador perdería `dynamodb:LeadingKeys`. Las dos entradas van tras una sola.
export function simulateArgs(
  source: string,
  partition: string,
  table: string,
  policyFile: string,
  actions: string[],
): string[] {
  return [
    'iam',
    'simulate-principal-policy',
    '--policy-source-arn',
    source,
    '--action-names',
    ...actions,
    '--resource-arns',
    table,
    '--context-entries',
    `ContextKeyName=dynamodb:LeadingKeys,ContextKeyValues=${partition},ContextKeyType=stringList`,
    `ContextKeyName=aws:PrincipalArn,ContextKeyValues=${source},ContextKeyType=string`,
    '--resource-policy',
    `file://${policyFile}`,
  ];
}

import {
  ACCOUNT,
  REGION,
  FOUNDATION_STACK,
  roleArn,
  allow,
  policy,
  githubTrust,
  ceilingPolicy,
  BOUNDARY_GROUPS,
  BOUNDARY_NAMES,
  foundationCloudformationPolicy,
  foundationPipelinePolicy,
  foundationTrust,
  PREFIX,
} from './delivery.ts';

/** Documentos IAM que debe crear una persona con permisos de administración (prerrequisitos). */
export function adminDocuments(): Record<string, unknown> {
  return {
    ...Object.fromEntries(
      BOUNDARY_GROUPS.map((group) => [
        `${BOUNDARY_NAMES[group]}.policy.json`,
        ceilingPolicy(group),
      ]),
    ),
    [`${PREFIX}iam-migration.trust.json`]: githubTrust('foundation'),
    [`${PREFIX}iam-migration.policy.json`]: policy([
      allow(
        [
          'iam:GetPolicy',
          'iam:GetPolicyVersion',
          'iam:ListPolicyVersions',
          'iam:CreatePolicyVersion',
        ],
        Object.values(BOUNDARY_NAMES).map((name) => `arn:aws:iam::${ACCOUNT}:policy/${name}`),
      ),
      allow(
        ['iam:CreatePolicy'],
        [BOUNDARY_NAMES.distribution, BOUNDARY_NAMES.deploy].map(
          (name) => `arn:aws:iam::${ACCOUNT}:policy/${name}`,
        ),
      ),
      allow(['iam:GetRolePolicy', 'iam:PutRolePolicy'], [roleArn('foundation-cloudformation')]),
      allow(['iam:UpdateAssumeRolePolicy'], [roleArn('foundation')]),
      allow(['iam:GetRole'], [`arn:aws:iam::${ACCOUNT}:role/${PREFIX}*`]),
      allow(
        ['cloudformation:GetTemplate'],
        [`arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/${FOUNDATION_STACK}/*`],
      ),
    ]),
    [`${PREFIX}foundation.policy.json`]: foundationPipelinePolicy(),
    [`${PREFIX}foundation.trust.json`]: foundationTrust('foundation'),
    [`${PREFIX}foundation-cloudformation.policy.json`]: foundationCloudformationPolicy(),
    [`${PREFIX}foundation-cloudformation-transition.policy.json`]:
      foundationCloudformationPolicy(true),
    [`${PREFIX}foundation-cloudformation.trust.json`]: foundationTrust('foundation-cloudformation'),
  };
}

import {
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
    [`${PREFIX}foundation.policy.json`]: foundationPipelinePolicy(),
    [`${PREFIX}foundation.trust.json`]: foundationTrust('foundation'),
    [`${PREFIX}foundation-cloudformation.policy.json`]: foundationCloudformationPolicy(),
    [`${PREFIX}foundation-cloudformation-transition.policy.json`]:
      foundationCloudformationPolicy(true),
    [`${PREFIX}foundation-cloudformation.trust.json`]: foundationTrust('foundation-cloudformation'),
  };
}

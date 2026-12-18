#!/usr/bin/env bash
# Solo GitHub Actions, bajo el rol OIDC delegado del entorno foundation.
set -euo pipefail

account=650387442642
region=us-east-1
docs=deploy/admin
snapshot="${RUNNER_TEMP:?}/daywave-iam-before"
service_role=tracks365-foundation-cloudformation
export AWS_REGION="$region" AWS_DEFAULT_REGION="$region" AWS_PAGER=''

[[ "${GITHUB_ACTIONS:-}" == true && "${GITHUB_REF:-}" == refs/heads/main ]]
role="${FOUNDATION_IAM_ROLE_ARN:?Falta FOUNDATION_IAM_ROLE_ARN}"
[[ "$role" =~ ^arn:aws:iam::$account:role/[a-zA-Z0-9+=,.@_/-]+$ ]]
principal=$(aws sts get-caller-identity --query Arn --output text)
[[ "$principal" == "arn:aws:sts::$account:assumed-role/${role##*/}/"* ]]

policy_arn() {
  printf 'arn:aws:iam::%s:policy/tracks365-%s-ceiling' "$account" "$1"
}

snapshot_iam() {
  umask 077
  mkdir -p "$snapshot"
  aws cloudformation get-template --stack-name tracks365-foundation > "$snapshot/foundation-template.json"
  aws iam get-role-policy --role-name "$service_role" --policy-name project > "$snapshot/foundation-project.json"
  aws iam get-role --role-name tracks365-foundation --query Role.AssumeRolePolicyDocument \
    > "$snapshot/foundation-pipeline-trust.json"
  for group in runtime delivery; do
    local arn version
    arn=$(policy_arn "$group")
    version=$(aws iam get-policy --policy-arn "$arn" --query Policy.DefaultVersionId --output text)
    [[ "$version" =~ ^v[0-9]+$ ]]
    aws iam get-policy-version --policy-arn "$arn" --version-id "$version" > "$snapshot/$group.json"
  done
}

default_document() {
  aws iam get-policy-version --policy-arn "$1" --version-id "$2" --query PolicyVersion.Document --output json |
    jq -cS .
}

apply_boundary() {
  local group=$1 create=$2 arn file version expected existing count
  arn=$(policy_arn "$group")
  file="$docs/tracks365-$group-ceiling.policy.json"
  expected=$(jq -cS . "$file")
  if version=$(aws iam get-policy --policy-arn "$arn" --query Policy.DefaultVersionId --output text 2>"$RUNNER_TEMP/daywave-get-policy.err"); then
    existing=$(default_document "$arn" "$version")
    if [[ "$existing" == "$expected" ]]; then return; fi
    if [[ "$create" == yes ]]; then
      echo "La boundary $group ya existe con otro documento. Revisar antes de continuar."
      exit 1
    fi
    count=$(aws iam list-policy-versions --policy-arn "$arn" --query 'length(Versions)' --output text)
    [[ "$count" -lt 5 ]] || { echo "Sin cupo para una nueva versión de $group."; exit 1; }
    aws iam create-policy-version --policy-arn "$arn" --policy-document "file://$file" --set-as-default > /dev/null
  else
    [[ "$create" == yes ]] && grep -q '(NoSuchEntity)' "$RUNNER_TEMP/daywave-get-policy.err" || exit 1
    aws iam create-policy --policy-name "tracks365-$group-ceiling" --policy-document "file://$file" > /dev/null
  fi
}

assert_foundation_bindings() {
  local name actual arn bindings
  bindings=$(jq -er '.Resources | to_entries | map(select(.value.Type=="AWS::IAM::Role") | [.value.Properties.RoleName, .value.Properties.PermissionsBoundary]) | select(length > 0) | .[] | @tsv' cdk.foundation.out/Tracks365Foundation.template.json)
  while IFS=$'\t' read -r name arn; do
    actual=$(aws iam get-role --role-name "$name" --query Role.PermissionsBoundary.PermissionsBoundaryArn --output text)
    [[ "$actual" == "$arn" ]] || { echo "Boundary inesperada para $name."; exit 1; }
  done <<< "$bindings"
}

case "${1:-}" in
  backup)
    snapshot_iam
    ;;
  prepare)
    snapshot_iam
    apply_boundary distribution yes
    apply_boundary deploy yes
    apply_boundary runtime no
    aws iam put-role-policy --role-name "$service_role" --policy-name project \
      --policy-document "file://$docs/tracks365-foundation-cloudformation-transition.policy.json"
    # El rol de pipeline existe fuera del stack y conserva su identidad al cambiar el trust.
    aws iam update-assume-role-policy --role-name tracks365-foundation \
      --policy-document "file://$docs/tracks365-foundation.trust.json"
    ;;
  finalize)
    assert_foundation_bindings
    snapshot_iam
    apply_boundary delivery no
    aws iam put-role-policy --role-name "$service_role" --policy-name project \
      --policy-document "file://$docs/tracks365-foundation-cloudformation.policy.json"
    ;;
  update)
    # Cambio de permisos sobre las boundaries ya publicadas: nueva versión de cada una y política vigente del rol de CloudFormation.
    snapshot_iam
    for group in runtime distribution delivery deploy; do apply_boundary "$group" no; done
    aws iam put-role-policy --role-name "$service_role" --policy-name project \
      --policy-document "file://$docs/tracks365-foundation-cloudformation.policy.json"
    ;;
  *) exit 2 ;;
esac

# Deployment

Merging into `main` starts the usual deployment. Set the repository variable `DAYWAVE_PAUSE_API_DEPLOY=true` to integrate workflow changes with validation while skipping the application jobs and release publication. Resume or dispatch deployment only after separate approval. The repository needs no CDK bootstrap.

## Model

- Account `650387442642`, region `us-east-1` (fixed in `infra/delivery.ts`).
- Two stacks: **`tracks365-foundation`** (assets bucket and roles) and **`tracks365-api`** (the application).
- The API stack **neither creates nor modifies IAM**: it imports the roles the foundation creates. Assets go to the foundation bucket (`CliCredentialsStackSynthesizer`).
- Each role uses its group’s boundary: `tracks365-runtime-ceiling` (application), `tracks365-distribution-ceiling` (social distribution), `tracks365-delivery-ceiling` (pipeline and secrets), and `tracks365-deploy-ceiling` (API CloudFormation). An administrator manages each boundary, which is the union of its group’s permissions.
- GitHub OIDC authentication with an immutable subject (owner and repository id). No long-lived keys.

| Role                                                                                                                       | Assumed by                                               | Purpose                                                                           |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `tracks365-foundation`                                                                                                     | `foundation` workflow (environment `foundation`)         | Manages the foundation change set                                                 |
| `tracks365-foundation-cloudformation`                                                                                      | CloudFormation                                           | Creates the roles (only with the boundary) and the bucket                         |
| `tracks365-prepare`                                                                                                        | `plan` job (environment `plan`)                          | Uploads assets and creates the change set                                         |
| `tracks365-execute`                                                                                                        | `deploy` job (environment `production`)                  | Executes the reviewed change set                                                  |
| `tracks365-cloudformation`                                                                                                 | CloudFormation                                           | Creates the API resources                                                         |
| `tracks365-secrets`                                                                                                        | `sync-secrets` workflow (environment `secrets`)          | Writes Spotify and X parameters                                                   |
| `tracks365-http`, `tracks365-playlist`, `tracks365-xpost`, `tracks365-admin`, `tracks365-editorial`, `tracks365-scheduler` | Lambda / Scheduler                                       | Runtime, minimum permissions                                                      |
| `tracks365-generate`                                                                                                       | -                                                        | Retired legacy generator: no function uses it; kept until its removal (see below) |
| `tracks365-social`                                                                                                         | Lambda                                                   | Distribution to Instagram, Threads, and Facebook                                  |
| `tracks365-editorial-loader`                                                                                               | `editorial-load` workflow (environment `editorial-load`) | Editorial load, tick and alerts                                                   |
| `tracks365-spotify-purge`                                                                                                  | `editorial-load` workflow (environment `editorial-load`) | Spotify data cleanup; temporary (see "Spotify data cleanup")                      |

## Prerequisites (once, with administrator permissions)

The documents are generated in `deploy/admin/` (`npm run admin:policies` regenerates them; a test checks they are up to date).

1. The `token.actions.githubusercontent.com` OIDC provider in the account (already there if another repo uses it).
2. Managed policies for the four groups:

   ```bash
   for group in runtime distribution delivery deploy; do
     aws --profile PERFIL_ADMIN --region us-east-1 iam create-policy --policy-name tracks365-$group-ceiling \
       --policy-document file://deploy/admin/tracks365-$group-ceiling.policy.json
   done
   ```

3. Foundation CloudFormation role:

   ```bash
   aws --profile PERFIL_ADMIN --region us-east-1 iam create-role --role-name tracks365-foundation-cloudformation \
     --assume-role-policy-document file://deploy/admin/tracks365-foundation-cloudformation.trust.json
   aws --profile PERFIL_ADMIN --region us-east-1 iam put-role-policy --role-name tracks365-foundation-cloudformation --policy-name project \
     --policy-document file://deploy/admin/tracks365-foundation-cloudformation.policy.json
   ```

4. Foundation pipeline role:

   ```bash
   aws --profile PERFIL_ADMIN --region us-east-1 iam create-role --role-name tracks365-foundation \
     --assume-role-policy-document file://deploy/admin/tracks365-foundation.trust.json
   aws --profile PERFIL_ADMIN --region us-east-1 iam put-role-policy --role-name tracks365-foundation --policy-name project \
     --policy-document file://deploy/admin/tracks365-foundation.policy.json
   ```

5. GitHub environments (Settings → Environments), all restricted to the `main` branch:
   - `foundation`: required reviewers (it changes IAM roles).
   - `plan`: no reviewers.
   - `production`: no reviewers. Merging the release into `main` is the authorization.
   - `secrets`: no reviewers (its only workflow is manual). `scripts/setup-github-secrets.sh` creates it.

When a group’s permissions change, the administrator publishes a new version of its boundary before updating the foundation. Use `iam create-policy-version --set-as-default` with the ARN and document for that group. If the role list changes, also update the foundation CloudFormation role’s `project` policy using its regenerated document.

Each managed policy allows up to five versions and 6,144 characters excluding whitespace. The generator compacts the boundaries without changing their permissions, and a test checks the quota. Retain the version needed for rollback.

In every command, replace `PERFIL_ADMIN` with a local AWS CLI profile that has the necessary administrative permissions. Before each mutation, verify the identity and check the target account and region:

```bash
aws sts get-caller-identity --profile PERFIL_ADMIN --region us-east-1
```

The account must be `650387442642` and the region `us-east-1`; do not continue otherwise.

## First deployment

Workflows only run from `main`, so a release (`release/x.x.x` → `main`) is needed first.

1. Run the **foundation** workflow and approve the `foundation` environment. It creates the bucket and the roles. It stays manual: it changes delivery roles.
2. Merging the release into `main` starts **build and deploy**. The `validate` job checks the commit; the `plan` job packages, uploads assets and creates the change set (summarized on the run page); the `deploy` job executes that same change set with no further approval; `release.yml` then publishes the tag and GitHub release `v<package.json version>`, with the `CHANGELOG.md` notes, if they do not exist yet. Finally `sync-dev.yml` opens the `main` to `dev` pull request. **build and deploy** can also be run by hand from `main`, with the same configuration and no inputs.

The `plan` job stops if the change set touches IAM or removes or replaces the table.

### Role changes before a release

The API stack imports its roles, so a release whose code needs a new role or new permissions must find them already in place. Workflows only run from `main`, which still has the previous release, so an administrator updates the foundation **before** merging that release, from the release branch, with the same template and checks as the workflow (after publishing the regenerated boundaries and policy, see Prerequisites):

```bash
npm ci && npm run synth:foundation
jq -c . cdk.foundation.out/Tracks365Foundation.template.json > foundation-template.json  # 51200-byte limit
P="--profile PERFIL_ADMIN --region us-east-1"; S=tracks365-foundation; C=admin-$(date +%Y%m%d%H%M%S)
aws $P cloudformation create-change-set --stack-name $S --change-set-name $C --change-set-type UPDATE \
  --template-body file://foundation-template.json \
  --role-arn arn:aws:iam::650387442642:role/tracks365-foundation-cloudformation --capabilities CAPABILITY_NAMED_IAM
aws $P cloudformation wait change-set-create-complete --stack-name $S --change-set-name $C
aws $P cloudformation describe-change-set --stack-name $S --change-set-name $C \
  --query 'Changes[].ResourceChange.[Action,LogicalResourceId,ResourceType,Replacement]' --output table
# Continue only if every change is an AWS::IAM::Role or S3 resource, Add or Modify, with no replacement.
aws $P cloudformation execute-change-set --stack-name $S --change-set-name $C
aws $P cloudformation wait stack-update-complete --stack-name $S
```

Once the release is on `main`, the **foundation** workflow would find nothing to change; it is only needed for the next role change made through `main`.

The public API playback routes (`/spotify`) and the cover routes (`/cover-art`, which only read `WORK`) require the `tracks365-http` role to have `ssm:GetParameters` on the Spotify app credentials and `dynamodb:GetItem` on `WORK`, `CATART` and `LINK`, and the `runtime` boundary to allow them. If the deployed foundation lacks them, publish the regenerated `runtime` boundary and apply the foundation with this procedure **before** deploying the API. Without those permissions, those routes fail and the rest of the API is unaffected.

When a later release changes the boundaries or the foundation CloudFormation policy and the API deploy is paused, merge the release first, then run **foundation** from `main` in this order: `update-iam` (a new version of each boundary whose document changed, plus the steady-state policy; it stops if a boundary has no free version slot), `plan`, review the change set and `apply`. Resume the API deployment only after that.

### Migrating from one boundary

1. Save the deployed `tracks365-foundation` template, its CloudFormation role’s `project` policy, and the active version of `tracks365-ceiling`. Create both new boundaries and retain the old one unchanged.
2. Apply `deploy/admin/tracks365-foundation-cloudformation-transition.policy.json` as the foundation CloudFormation role’s `project` policy. During the transition, the role can restore the old boundary only to pre-existing roles. New roles require the corresponding boundary at creation.
3. Review and execute the foundation change set. Existing roles must update in place and retain their names and trust relationships. Verify that the stack completes successfully and that each role has its group’s boundary ARN.
4. Apply `deploy/admin/tracks365-foundation-cloudformation.policy.json` as the `project` policy to end the transition. Keep the previous boundary available for recovery during the rollback window. Then merge the API release.

### Migrating to four boundaries

Run only through GitHub Actions on `main`, with reviewers on `foundation`. Its `FOUNDATION_IAM_ROLE_ARN` environment variable identifies an OIDC role delegated through the central IAM pipeline. The `tracks365-iam-migration.{trust,policy}.json` documents set its scope. The regular foundation role cannot administer boundaries.

1. `foundation / backup-iam` saves the previous template, the CloudFormation service role policy, the foundation pipeline role trust, and the active versions of `runtime` and `delivery`.
2. `foundation / prepare-iam` creates `distribution` and `deploy`, updates `runtime`, and applies the transition policy and updates the foundation pipeline role’s OIDC trust in place. `delivery` still carries the CloudFormation permissions.
3. `foundation / plan` creates a change set. Review the resources and pass the exact ARN to `foundation / apply` from the same SHA. The workflow rejects removals, confirmed or conditional replacements, changes outside IAM/S3, and mismatches with the synthesized template.
4. `foundation / finalize-iam` checks every role's boundary, publishes the reduced `delivery` policy, and applies the steady-state policy.

For recovery after finalization, retain the stage 1 backup. Use the authorized IAM pipeline to restore the previous `delivery` version and the transition policy first. CloudFormation can then return the API role to its previous boundary without changing its identity. Retain the new boundaries until no roles use them.

### Renaming the repository

The OIDC subject includes the repository name (`repo:<owner>@<owner id>/<name>@<repository id>:environment:<environment>`; `gh api repos/<owner>/<name>/actions/oidc/customization/sub` shows the current prefix), so a rename invalidates every trust policy until they are updated. The `foundation` workflow cannot fix it: it assumes `tracks365-foundation`, whose trust policy is one of the changes. Order, with administrator permissions and before merging any release that deploys:

1. Update `GITHUB_REPOSITORY` in `infra/delivery.ts` and run `npm run admin:policies`.
2. Apply the new trust to the manual role: `aws --profile PERFIL_ADMIN iam update-assume-role-policy --role-name tracks365-foundation --policy-document file://deploy/admin/tracks365-foundation.trust.json`.
3. Update the stack-managed roles (`prepare`, `execute`, `secrets`) with the manual change set above.
4. Verify without deploying: `aws --profile PERFIL_LECTURA iam get-role --role-name <role> --query Role.AssumeRolePolicyDocument` must show the current subject for each of `tracks365-foundation`, `tracks365-prepare`, `tracks365-execute` and `tracks365-secrets`. Once the code is on `main`, running the `foundation` workflow assumes its role and finds nothing to change.

### Retiring the legacy generator

The API stack no longer declares the legacy generator: the `tracks365-api-generate` Lambda, its log group, the `tracks365-api-generate-errors` alarm and the `tracks365-daily-track` Scheduler. No code reads the OpenAI parameters any more. The foundation still keeps the `tracks365-generate` role and the permissions that delete those resources, because the foundation only accepts `Add` and `Modify`. Nothing here runs as part of a code change. Order:

1. Before the release, confirm read-only that `CONFIG/editorial-model` exists in the table and that `tracks365-daily-track` is `DISABLED`.
2. Deploy the API release as usual. CloudFormation deletes the four resources with the current `tracks365-cloudformation` permissions (function, log group and alarm prefixes, and `scheduler:DeleteSchedule` on `tracks365-daily-track`). The generator's logs are deleted with their log group. The retirement itself needs no foundation or boundary update (the same release does, for the playback permissions of the `tracks365-http` role and for the `tracks365-spotify-purge` cleanup role; see below). Afterwards, check that only the four expected Schedulers remain and that `tracks365-api-generate` no longer exists.
3. In a later foundation change, once that release's rollback window has passed (an older API version needs the role), remove `generate` from `infra/delivery.ts` (`BOUNDARY_ROLES`, `rolePolicies`, `roleTrust`, `LEGACY_BOUNDARY_ROLES`, `iam:PassRole` and the `scheduler` role's `lambda:InvokeFunction`), `RETIRED_DAILY_SCHEDULE_NAME` from the `tracks365-cloudformation` policy and the OpenAI entries from `SSM_PARAMETERS`, then run `npm run admin:policies`. The change set removes `generateRole` (`AWS::IAM::Role`). The `foundation` workflow rejects removals, so an administrator applies it with the manual procedure in "Role changes before a release", checking that this is the only `Remove`. Apply it while the foundation CloudFormation role still has the current `project` policy (it needs `iam:DeleteRole` on that role). Then publish the regenerated `project` policy and the reduced `runtime` and `deploy` boundaries.
4. `/tracks365/selection/criteria-weights` can be deleted from Parameter Store at Mati's discretion; `/tracks365/openai/*` is used by the autonomous curator and must stay.

## Application configuration

Deployment configuration is versioned in [`deploy/production.json`](deploy/production.json):

```json
{
  "corsAllowedOrigins": ["https://daywave.club", "https://daywave.matiasgaleano.dev"],
  "playlistScheduleEnabled": false,
  "xPostScheduleEnabled": false,
  "editorialScheduleEnabled": false,
  "socialScheduleEnabled": false,
  "socialChannels": []
}
```

- `playlistScheduleEnabled`: yearly playlist sync (12:30 UTC).
- `xPostScheduleEnabled`: daily X publication (12:00 UTC).
- `editorialScheduleEnabled`: hourly editorial tick (`cron(0 * * * ? *)`).
- `socialScheduleEnabled`: distribution to Instagram, Threads, and Facebook every 15 minutes (`cron(0/15 * * * ? *)`).
- `socialChannels`: channels the social Lambda may use (`instagram`, `threads`, `facebook`). Empty means none. X cannot be enabled here.

The editorial tick, the playlist sync and Meta distribution (Instagram, Threads and Facebook) are **enabled** in the file; the X post schedule stays disabled (manual). Changing their state, or the CORS list, is a reviewed change to that file that reaches production with the next release; a code deployment never changes them by itself. The workflow passes the values to CDK as context and ignores inherited `PLAYLIST_SCHEDULE_ENABLED`, `PLAYLIST_SYNC_TIME_UTC`, `X_POST_SCHEDULE_ENABLED`, `EDITORIAL_SCHEDULE_ENABLED`, `SOCIAL_SCHEDULE_ENABLED`, and `SOCIAL_CHANNELS`. The `plan` job synthesizes once and fails, before creating the change set, if the synthesized state differs from the file; the change set is then prepared from that same verified assembly. The run summary lists each schedule with its state and UTC time. Enable each one only after its credentials exist and a manual run has been verified. The playlist time must be 12:00 UTC or later.

### Credentials (Parameter Store)

Parameter Store is the operational source the backend reads: `SecureString` parameters under `/tracks365`, encrypted with the default `aws/ssm` key (no extra KMS permissions are needed). They are never committed and never reach the frontend. Each Lambda role can read only what it needs:

| Parameter                                      | Content                                              | Read by                   | Written by               |
| ---------------------------------------------- | ---------------------------------------------------- | ------------------------- | ------------------------ |
| `/tracks365/spotify/client-id`                 | Spotify app client id                                | playlist, http, editorial | `sync-secrets`           |
| `/tracks365/spotify/client-secret`             | Spotify app client secret                            | playlist, http, editorial | `sync-secrets`           |
| `/tracks365/spotify/refresh-token`             | Owner refresh token                                  | playlist                  | `sync-secrets`, playlist |
| `/tracks365/spotify/refresh-token-seed-sha256` | SHA-256 of the last refresh token seeded from GitHub | -                         | `sync-secrets`           |
| `/tracks365/x/consumer-key`                    | X Consumer Key                                       | xpost                     | `sync-secrets`           |
| `/tracks365/x/consumer-secret`                 | X Consumer Secret                                    | xpost                     | `sync-secrets`           |
| `/tracks365/x/access-token`                    | @daywave365 Access Token                             | xpost                     | `sync-secrets`           |
| `/tracks365/x/access-token-secret`             | @daywave365 Access Token Secret                      | xpost                     | `sync-secrets`           |
| `/tracks365/meta/app-secret`                   | Meta app secret                                      | social                    | `sync-secrets`           |
| `/tracks365/meta/page-id`                      | Facebook Page id                                     | social                    | `sync-secrets`           |
| `/tracks365/meta/page-access-token`            | Page token (Facebook and Instagram)                  | social                    | `sync-secrets`           |
| `/tracks365/meta/instagram-user-id`            | Instagram professional account id                    | social                    | `sync-secrets`           |
| `/tracks365/threads/user-id`                   | Threads user id                                      | social                    | `sync-secrets`           |
| `/tracks365/threads/access-token`              | Threads long-lived token                             | social                    | `sync-secrets`, social   |
| `/tracks365/threads/access-token-seed-sha256`  | SHA-256 of the last seeded Threads token             | -                         | `sync-secrets`           |

#### Spotify credentials: GitHub Secrets → Parameter Store

The source of the Spotify credentials is the `secrets` environment of the GitHub repository, with three secrets: `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` and `SPOTIFY_REFRESH_TOKEN`. The manual **sync-secrets** workflow (no inputs, `main` only) assumes `tracks365-secrets` through OIDC and copies them to Parameter Store. For Spotify, that role reads and writes the four listed parameters and reads only the refresh token history.

- It validates that all three secrets exist and are not empty before writing anything; it never writes an empty value.
- It is idempotent: it writes only what differs, and prints only parameter names and actions (`created`, `updated`, `unchanged`, `kept-rotated`).
- Spotify can return a new refresh token when the playlist Lambda renews the access token; the Lambda saves it in Parameter Store. The seed parameter keeps the SHA-256 of the last value seeded from GitHub: while `SPOTIFY_REFRESH_TOKEN` does not change, a later sync keeps the rotated token (`kept-rotated`) instead of restoring the old one. A new value in GitHub (a new authorization) is seeded and replaces it; a value that Parameter Store already held in an earlier version (its history) is never restored. The Lambda, in turn, does not save a rotation if the parameter no longer holds the token it started from (a warm instance after a sync or a new authorization).
- Parameter Store has no conditional writes, so do not run **sync-secrets** while the playlist Scheduler may be running.
- Code deployments do not depend on this workflow. It runs for the initial load and after each rotation.

Initial load or rotation, from WSL at the repository root (needs `gh` authenticated with admin access to the repository, Node 24 and `npm ci`):

```bash
bash scripts/setup-github-secrets.sh
```

The script asks for the values without echo and sends them to `gh secret set` through stdin, so nothing stays in the shell history. It creates the `secrets` environment restricted to `main`, can remove the `production` reviewers (only after checking that `main` requires a pull request and restricting `plan` and `production` to `main`), runs the Spotify authorization to obtain a refresh token (or accepts an existing one), and can also seed Parameter Store right away with `AWS_PROFILE=architect`. Then:

```bash
gh workflow run sync-secrets.yml --repo matigaleanodev/daywave-api --ref main
```

No code reads the OpenAI parameters any more (see "Retiring the legacy generator").

#### X credentials

Load the four OAuth 1.0a secrets by following the [X posting procedure](docs/x-posts.md#operations). The workflow calls `GET /2/users/me` before syncing. Run the operator identity check after syncing and before authorizing live publishing.

#### Meta and Threads credentials

Use the GitHub `secrets` environment variable `META_APP_ID` and secrets `META_APP_SECRET`, `META_PAGE_ID`, `META_PAGE_ACCESS_TOKEN`, `META_INSTAGRAM_USER_ID`, `THREADS_USER_ID`, and `THREADS_ACCESS_TOKEN`. Manually dispatch **sync-secrets** from `main` with `scope=meta-threads` to write only those groups under `/tracks365` in `us-east-1`. The App ID is a `String`; the remaining values and the seed fingerprint are `SecureString`. The `spotify-x` option keeps the previous flow.

With `replace_threads_authorization=false`, a different Threads token already stored is preserved even when the seed fingerprint or history is unavailable. Use `replace_threads_authorization=true` only for a specifically approved new authorization and with no running social Lambda invocations. The history and fingerprint reject previously seeded values in that path. Parameter Store has no conditional writes.

**Preview rehearsal**. From `main`, `foundation / check-social` checks all three channels using read-only permissions. For an approved publication, store the approved public-facing sample JSON in the temporary `SOCIAL_PREVIEW_SAMPLE_JSON` secret in the `foundation` environment (fields `title`, `artist`, `album`, `releaseYear`, English `note`, and optional `romanized`). Run `publish-social` with the format, preview ID, and one explicit channel, then `reconcile-social` with the same ID and channel. The operator can write only to `DISTPRE` and `social/pre_*` in the private production bucket. The social Lambda continues to write only to `DIST`. The rehearsal requires the foundation, and runs without deploying the API or enabling Schedulers. When Meta or Threads rejects a publication, the `DIST` or `DISTPRE` record keeps the HTTP status and a sanitized `diagnostic` (Meta `code`, `subcode`, `type`, bounded `message`, operation and `fbtraceId`), never tokens, signed URLs or long IDs. Read it with `node scripts/social.ts status [--prelaunch] [--channel <channel>]` or with `foundation / status-social` (rehearsal records only, optional preview ID and channel); `publish-social`, `reconcile-social` and `check-social` also show it in their summary, even when they fail. `check-social` also validates, for Facebook, that the token is a `PAGE` token (a `USER` token returns `ok=false` with an explanation), its validity and expiry, that it belongs to the configured Page, the granted permissions and, when Meta reports them, the Page tasks; its `checks` field separates what was verified from what only a real publication can prove.

### Spotify Developer setup (manual)

1. With the owner account (Spotify **Premium** is required in Development Mode), create an app in the Spotify Developer Dashboard, select the Web API, and register the redirect URI `http://127.0.0.1:8888/callback` (loopback IP literal; `localhost` is not accepted). The client id and secret are in the app settings.
2. Run `bash scripts/setup-github-secrets.sh` and accept the OAuth authorization. It requests only `playlist-modify-public` and `playlist-read-private` (listing the account playlists to find one by name needs it, even for public ones; in Development Mode `GET /users/{id}/playlists` returns 403), opens a temporary server on `127.0.0.1:8888`, and stores the refresh token in GitHub (and in Parameter Store if requested) without printing it. WSL 2 forwards `127.0.0.1` to the Windows browser.
3. The refresh token can be revoked or expire; the sync then fails with `invalid_grant` and step 2 must be repeated, followed by **sync-secrets**. A token keeps the scopes granted when it was issued: after a scope change, authorize again before the next sync. To authorize again without typing the app credentials: `AWS_PROFILE=architect AWS_REGION=us-east-1 node scripts/spotify-authorize.ts --from-ssm --github-secret --store`.

4. `AWS_PROFILE=PERFIL_AUTORIZADO node scripts/playlist.ts sync` is a dry run: it does not modify playlists or sync records, and only days that have ended in every time zone (from 12:00 UTC of D+1) are considered. With a stored playlist record for the year it reads the real playlist and reports what it would add; without a record it does not query Spotify and the result is an upper bound (when writing, an existing playlist with the same name is reused instead of duplicated). Its only possible write is saving to Parameter Store a refresh token that Spotify rotated (needs `ssm:PutParameter`), because discarding it could invalidate the authorization. If that save fails the run aborts (exit code 1). `--write` is the only way to create playlists or add tracks. If the script rotates and saves the token while a playlist Lambda is warm, that instance keeps the previous token until a cold start: do not run the script while the playlist Scheduler may be running.

### Autonomous curator credentials

The curator reads `/tracks365/openai/api-key` (required) and `/tracks365/openai/model` (optional, default `gpt-6-luna`) from Parameter Store. Enter the key yourself, without it reaching a shell history, a file or a log:

```bash
read -rs -p "OpenAI API key: " OPENAI_KEY; echo
aws --profile PERFIL_AUTORIZADO --region us-east-1 ssm put-parameter --name /tracks365/openai/api-key --type SecureString --overwrite --value "$OPENAI_KEY"
unset OPENAI_KEY
aws --profile PERFIL_AUTORIZADO --region us-east-1 ssm put-parameter --name /tracks365/openai/model --type String --overwrite --value gpt-6-luna
```

Changing the model needs no deployment. These parameters are used again, so they must not be deleted.

### Editorial operation

The editorial tick only writes after the initial load (`CONFIG/editorial-model`) and after `node scripts/editorial.ts tick enable --reason=M --write`; `tick disable` pauses it without a release. Order to turn it on: deploy the foundation (it creates `tracks365-admin` and `tracks365-editorial`), deploy the API with `editorialScheduleEnabled: false`, verify the initial load, run `tick enable`, then release the change to `editorialScheduleEnabled: true`. Alert emails need a manual email subscription to the `EditorialAlertsTopicArn` topic (output of `tracks365-api`); the stack creates none.

The protected admin API (`AdminApiUrl` output) only accepts SigV4 requests from principals in the account with this permission, added by an administrator:

```json
{
  "Effect": "Allow",
  "Action": "execute-api:Invoke",
  "Resource": "arn:aws:execute-api:us-east-1:650387442642:<api-id>/$default/*/api/admin/*"
}
```

Grant this permission to the operator role, scoped to the HTTP methods and routes it needs. The Lambda records the authenticated ARN in editorial history. Its own role reads configuration, alerts and closure records, and writes the editorial partitions used by the routes. Deletes are restricted to `TRACK` and `CLAIM`. Only this role creates special editions (`EXTRA`); the public Lambda reads them and the editorial tick queries them without being able to write them.

Example read: `AWS_PROFILE=OPERATOR_PROFILE ADMIN_API_URL=<AdminApiUrl> node scripts/editorial.ts alerts --json`.

In production, the table's resource policy denies those writes to SSO profiles: `tick status`, `tick enable`, `tick disable` and `alerts resolve` run through the `editorial-load` actions in the next section.

### Operating from GitHub Actions (`editorial-load`)

The manual **editorial-load** workflow only runs from `main`, in the `editorial-load` environment (required reviewers: every run is approved there). The repository is public, so the run summary shows only states and counts; the full report stays in the private bucket (for these actions, `editorial-load/<run>/informes/<action>-<run_id>.json` and `.stderr.txt`) and is read with a profile authorized on the bucket. `run` is an operator-chosen identifier (`^[a-z0-9][a-z0-9-]{2,40}$`) that groups the reports. Examples with `gh` (they can also be dispatched from the Actions tab):

```bash
W="gh workflow run editorial-load.yml --repo matigaleanodev/daywave-api --ref main"
```

**Tick and alerts** (role `tracks365-editorial-loader`, which already reads and writes `CONFIG`, `JOB` and `ALERT`; the foundation does not change). They download no inputs and take no backup. Writes require `reason`.

| Action          | Command                                                                           | Runs                                                          | Summary                                                 |
| --------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------- |
| `tick-status`   | `$W -f action=tick-status -f run=<run>`                                           | `editorial.ts tick status --json`                             | model active, enabled, lock and last tick               |
| `tick-enable`   | `$W -f action=tick-enable -f run=<run> -f reason="<reason>"`                      | `editorial.ts tick enable --reason=… --write --json`          | changed, written and final state                        |
| `tick-disable`  | `$W -f action=tick-disable -f run=<run> -f reason="<reason>"`                     | `editorial.ts tick disable --reason=… --write --json`         | changed, written and final state                        |
| `alert-resolve` | `$W -f action=alert-resolve -f run=<run> -f alert_key=<key> -f reason="<reason>"` | `editorial.ts alerts resolve <key> --reason=… --write --json` | change, level and status (never the key or the summary) |

`tick-enable` fails without `CONFIG/editorial-model` (verified initial load) and only has an effect if the `tracks365-editorial-tick` Scheduler is also enabled; `tick-disable` is the pause without a release. `alert_key` must have the shape of an alert key (`^[a-z][a-z-]*(#[A-Za-z0-9_.:-]{1,80}){0,3}$`); open keys are listed with `AWS_PROFILE=OPERATOR_PROFILE ADMIN_API_URL=<AdminApiUrl> node scripts/editorial.ts alerts`. A resolved alert reopens if the tick detects the problem again.

**Load inputs without Spotify data.** In `dry-run` and `load`, after checking the manifest and before running, the workflow runs `node scripts/spotify-purge.ts --check-file=…` on the six input JSON files and fails if any carries Spotify IDs, URIs, URLs or cover art (it reports paths only). `catalog/spotify-links.json` is still required in the manifest, in the own format (verdict, method, reasons and date per recording). `rollback` does not check it, because it undoes a load with its original inputs.

#### Spotify data cleanup

Actions `spotify-purge-dry-run`, `spotify-purge-backup`, `spotify-purge-write` and `spotify-purge-verify` use the temporary role `tracks365-spotify-purge`, assumed through OIDC only from the `editorial-load` environment. Exact permissions: `dynamodb:Scan` on the table; `GetItem` on the partitions it fixes; `UpdateItem` on `TRACK`, `EXTRA`, `PLAYLIST` and `PLAYLIST#*`; `PutItem` on `LINK`, `REQ` and `EVENT#*`; `DeleteItem` on `CLAIM` and `ARTIST` (legacy `id#…` reservations); `CreateBackup` and `DescribeBackup`; `s3:GetObject` on `editorial-load/*/identificaciones.json` and `s3:PutObject` on `editorial-load/*/informes/spotify-purge-*`. No Parameter Store and no other services. Boundary `tracks365-distribution-ceiling`. It is in `TABLE_WRITER_ROLES`.

Prior order (once, before the first write):

1. Merge this code into `main` with the API deployment paused (`DAYWAVE_PAUSE_API_DEPLOY=true`) and run **foundation** in this order: `update-iam` (new version of `tracks365-distribution-ceiling` and the `project` policy of the foundation CloudFormation role, which now includes the new role), `plan` and `apply`. This role adds only `Add spotifypurgeRole (AWS::IAM::Role)` to the change set; together with the rest of this release it also carries the `Modify` of the roles whose permissions change (such as `tracks365-http`), and never a `Remove` or a replacement. If it has to be applied before merging, an administrator does it from the release branch with "Role changes before a release", after publishing that boundary and that policy.
2. Deploy the API: the table's resource policy adds the role to the writers. It is the same release that stops storing Spotify data, so the cleanup always runs after it.
3. Optional: upload the approved identifications to `s3://tracks365-assets-650387442642-us-east-1/editorial-load/<run>/identificaciones.json` with an authorized profile (`src/privacy/identifications.ts` validates the format).

Procedure (each step is approved in the `editorial-load` environment):

```bash
$W -f action=spotify-purge-dry-run -f run=<run> [-f identifications=true]
# Review the summary and the report in S3. With identifications, note the hash shown in the summary.
$W -f action=spotify-purge-backup -f run=<run>
# Confirm that the backup is available and save the ARN from the summary.
# Confirm the exact scope and obtain explicit authorization before writing.
$W -f action=spotify-purge-write -f run=<run> -f backup_arn=<arn> -f confirm=tracks365-tracks [-f identifications=true -f inputs_sha256=<hash>]
$W -f action=spotify-purge-verify -f run=<run> [-f identifications=true]
```

- The backup action creates the on-demand backup `spotify-purge-<run>-<run_id>` and waits until it is available. The write checks that the backup belongs to the same table and `run`, that it is still available, and that `confirm=tracks365-tracks` was supplied. With identifications, it also checks the hash of the file reviewed in the dry run.
- The summary shows only the exit code and counts (scanned, with data, written, manual review, conflicts, items per partition and identification statuses). Item keys and recordings stay in the S3 report.
- Exit codes: `write` exits 2 if items were left for manual review or in conflict (repeat the write and review the report); `verify` exits 1 if any Spotify data remains or any identification from the file did not end up as approved.

Administrator steps after a `verify` returning 0 (no workflow performs them; deletion is irreversible):

1. Old inputs in S3: the 11b load inputs (`editorial-load/<run>/catalog/spotify-links.json` and any other input that `--check-file` flags) hold IDs. The bucket is versioned, so deleting the object leaves a delete marker and previous versions expire after 30 days. To delete them now, list with `aws --profile ADMIN_PROFILE s3api list-object-versions --bucket tracks365-assets-650387442642-us-east-1 --prefix editorial-load/<run>/catalog/spotify-links.json` and delete each version with `s3api delete-object --version-id`.
2. On-demand backups holding pre-cleanup data: `aws --profile ADMIN_PROFILE dynamodb list-backups --table-name tracks365-tracks --backup-type USER` lists the `editorial-load-*` and `spotify-purge-*` backups. Delete them with `dynamodb delete-backup --backup-arn …` once they are no longer needed for rollback.
3. Point-in-time recovery keeps 35 days of the pre-cleanup table and expires on its own. Do not disable it: the resource policy only lets the stack's CloudFormation role change it.

**Retiring the `tracks365-spotify-purge` role.** It is temporary: retire it after the launch, once `verify` returns 0 and the cleanup no longer needs to be repeated. In a later change, remove the role from `BOUNDARY_ROLES`, `rolePolicies`, `roleTrust` and `TABLE_WRITER_ROLES` (and `SPOTIFY_PURGE_PARTITIONS`), the `spotify-purge` job and its workflow actions, and its entry in `scripts/simulate-table-isolation.ts`; run `npm run admin:policies`. Order: first the API release (the table no longer accepts it as a writer); then the foundation change, which has a `Remove` of `spotifypurgeRole` and is therefore applied by an administrator with the "Role changes before a release" procedure, checking that it is the only `Remove`, while the foundation CloudFormation role still has the current `project` policy; finally, publish the regenerated `distribution` boundary and `project` policy. It can go together with retiring the `generate` role.

### Table write isolation probe

The table has a resource policy that denies item writes to every principal outside `TABLE_WRITER_ROLES`. `probe` checks that with the real identity, without writing: each call carries a condition no item can satisfy, on the reserved sort key `__probe__`. DynamoDB answers `ConditionalCheckFailed` (authorized, nothing written) or `AccessDenied` (denied, with the kind: resource policy, identity policy, boundary); anything else is `inconclusive` and proves nothing about authorization. A success would be a real write and is reported as `unexpected-success` (it fails the run). `BatchWriteItem`, PartiQL `INSERT` and `DELETE` and PartiQL transactions accept no impossible condition, so they are not probed (the output lists them): only IAM simulation and the policy text cover them.

- `node scripts/editorial.ts probe table` with `AWS_PROFILE` (SSO profiles, expected to be denied) or from GitHub Actions: the `probe` action of `editorial-load` (role `tracks365-editorial-loader`, matrix saved to S3, counts in the summary) and the `probe-social` stage of `foundation` (role `tracks365-social-operator`).
- The Lambdas with write roles (admin, editorial, playlist, xpost, social) answer `aws lambda invoke --invocation-type RequestResponse --payload '{"daywaveProbe":"table-write-isolation"}'` with the matrix of their own execution role, without running their job (check the response has `version: 1`; a mistyped event is rejected, never run as the real job). Only principals that can already invoke the function can send it.
- Execution order: the calls run one at a time. The seven operations of a partition share the same reserved key, and in parallel they collide (`TransactionConflict`), which leaves the verdict unclassified. Only a transient conflict (`TransactionConflict`) is retried, up to 3 times with 200, 800 and 2000 ms backoff; the evidence of every attempt is kept in `attempts`. A persistent conflict stays `inconclusive`; denials, other errors and successes are never retried.
- Exit codes of the workflow step (`scripts/probe-run.sh`): the probe's own code when it is not 0; `74` if the report could not be saved to S3; `65` if the report is missing or incomplete. The matrix and the stderr are always saved (`<prefix>.json` and `<prefix>.stderr.txt` in S3, private) even when the probe fails; the public log only carries counts, sizes, codes and the authorized/inconclusive operation-partition pairs. `probe-social` has no S3 destination (its role cannot write to the assets bucket and no permission was widened), so it prints the matrix (only operations, partitions and verdicts) and a redacted stderr (first 30 lines; any non-report output is redacted too).
- `AWS_PROFILE=P ADMIN_API_URL=<AdminApiUrl> node scripts/editorial.ts probe api`: one signed read (expects 200) and one unsigned request (expects 401 or 403) to the protected admin API.
- `AWS_PROFILE=observer node scripts/probe-verify.ts matrix.json --role=<role>` (or `--sso=<name>`): compares the executed matrix with the IAM simulator for the same identity and fails on any disagreement. Read-only.
- Not reachable without widening a trust policy or adding infrastructure: the `prepare` and `execute` roles (assumed by the `plan` and `production` environments of `build and deploy`) and `cloudformation` (assumed by the service). They stay covered by simulation and the policy text.

### Operator tools

Private CLIs with an authorized `AWS_PROFILE`; only the editorial use cases are also exposed, through the protected admin API.

- `node scripts/catalog.ts list [--json]`: the whole catalog in date order with status (`published`, `prepared`, `incomplete`), title, artist, note and dates without a track. Read-only.
- `node scripts/maintenance.ts replace --date=YYYY-MM-DD --file=track.json [--write]`: replaces a track whose date has not started in any time zone (UTC+14), with the same validation and repetition rules as `load-track`. If the new track cannot be saved, it puts the previous one back and reports what the date holds. `remove` refuses the same dates. A published track only accepts `edit-description`; an incomplete track on a started date stays unpublished until fixed by an administrator.
- `node scripts/spotify-check.ts <search|track> [--market=XX]`: read-only Spotify lookups with the app credentials, for local human use only (they print Spotify data to the terminal; never paste it into AI tools). `node scripts/spotify-check.ts verify-playback [--from=YYYY-MM-DD] [--days=N]` resolves the scheduled editions and the seven bank backups on demand (AR market) and prints only Daywave's own verdicts, with no IDs; exit code 2 if any is not `available`.
- `node scripts/playlist.ts info`: authorized account and registered annual playlists with their owner.
- `node scripts/playlist.ts rehearse [--write] [--playlist-id=ID] [--sample=file.json] [--now=ISO]`: runs the real sync against a test playlist owned by the authorized account, with sample tracks in memory. By default it uses the account's public `Daywave - Test` playlist (created with `--write` if missing; annual names are refused), a built-in sample of three well-known songs resolved on Spotify with dates 2027-01-01 to 2027-01-03, and the clock `2027-01-03T12:30:00Z`, so only the first two dates are added. It refuses registered annual playlists, playlists of other owners and samples that contain catalog tracks not yet eligible for a public playlist; with `--write` it runs twice and fails if the second pass adds anything.

### CORS

`corsAllowedOrigins` in `deploy/production.json` is passed to the synth as `CORS_ALLOWED_ORIGINS`. `infra/config.ts` is the single place that validates it:

- Origins as `scheme://host[:port]`, no path or trailing slash; duplicates are ignored.
- `*` is rejected. `https` is required, except `http` for `localhost` / `127.0.0.1`.
- Empty list = no CORS configuration.
- The file holds the **complete** list of production origins: the public frontend domain (`daywave.club`) and the previous one (`daywave.matiasgaleano.dev`), which redirects to it. Local frontend development uses fixtures or a local API, not production.

Test with `curl -i -H "Origin: https://<origin>" <api-url>/api/tracks` and look for `access-control-allow-origin`.

## Rollback

Data is never part of a rollback: the table has `DeletionPolicy: Retain` and point-in-time recovery, and no step in this section touches it.

- **A deployment fails.** If the change set fails, CloudFormation returns to the previous template and the `deploy` job fails. Before retrying, read the real stack state (`aws --profile AUTHORIZED_PROFILE --region us-east-1 cloudformation describe-stacks --stack-name tracks365-api`): `UPDATE_ROLLBACK_COMPLETE` accepts a new deployment; any other state needs manual review. A workflow that fails after `deploy` does not mean production was left unchanged.
- **A released version misbehaves.** The fix is a new `release/x.x.x` to `main` with the fix or a revert; the merge deploys it with the same checks. To stop the editorial jobs, that release keeps all four schedule flags at `false`. A revert keeps the published frontend origin in `corsAllowedOrigins` while the frontend uses it, and the configuration test requires it.
- **Required order to revert permissions.** Roles are added, never replaced: an older API version works with a newer foundation, but not the other way around. Revert in this order, each step after the previous one succeeded:
  1. The API, to a version that no longer uses the new roles or permissions (a release; until then CloudFormation needs those permissions to delete the resources that are no longer declared).
  2. To return to one boundary, verify that the previous policy is available at the saved version, then restore the foundation CloudFormation role’s transition policy.
  3. The foundation, with a change set of the saved previous template and the same commands as "Role changes before a release". Here the change set may include `Remove` only for roles that the reverted release added and the API no longer uses; no replacements or bucket changes.
  4. The `project` policy of `tracks365-foundation-cloudformation`, with `iam put-role-policy` and the copy saved before the change (the previous one cannot delete the new roles).
  5. If a boundary version changed, select the saved version with `iam set-default-policy-version` on that policy. Keep any boundary a role still uses.
- **Foundation migration fails.** The transition policy lets CloudFormation restore the existing roles’ boundary. Keep it until `UPDATE_ROLLBACK_COMPLETE`, verify the attached ARNs, and restore the saved administrative policy if canceling the migration. If the stack reaches `UPDATE_ROLLBACK_FAILED`, an administrator should check that the old boundary and transition policy are available before continuing the rollback.
- **Stuck rollback.** If a `tracks365-api` rollback ends in `UPDATE_ROLLBACK_FAILED`, an administrator unblocks it with `cloudformation continue-update-rollback --stack-name tracks365-api` (and `--resources-to-skip` only for resources checked by hand); `tracks365-execute` lacks that permission.

## Alarms

The stack declares no CloudWatch alarms. Function errors show up in their logs and in the basic Lambda metrics. The alerts topic keeps receiving the editorial notices.

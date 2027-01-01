# Changelog

[Español](CHANGELOG.es.md)

## 1.8.0

- Adds public Cover Art Archive endpoints for daily tracks and extras. A cover is available when the MusicBrainz release group matches the edition’s album.
- Uses the verified album cover on social artwork, with the Daywave sleeve as a fallback.

## 1.7.2

- Removes the four CloudWatch alarms of the scheduled jobs. Functions, logs, schedulers and the alerts topic do not change.

## 1.7.1

- Daywave moves to `daywave.club`: the API accepts it by CORS alongside the previous domain, which redirects to it, and social and X links and the social image domain use it. Meta and X reconciliation also recognizes posts made with the previous link.

## 1.7.0

- Enables the playlist sync and Meta distribution (Instagram, Threads and Facebook) schedulers. X stays manual. Nothing publishes before each edition's date: social waits for the date to start in every time zone and the playlist only adds finished days.

## 1.6.1

- The autonomous curator's default model is `gpt-6-luna`; `openai/model` in Parameter Store still overrides it. Documents the secure entry of the OpenAI key.

## 1.6.0

- Adds the autonomous curator as the last step of the editorial tick: it keeps a rolling 30-day schedule and seven reserve songs without manual approval, discovering songs with the model and MusicBrainz, ListenBrainz and Wikidata (never Spotify). It respects manual decisions, pinned dates and vetoes, and runs idempotently, at most one date per tick.
- The `system` actor can approve what meets the rules, record verified identifications and add new works; accepting reviews remains Mati's.
- Updates the editorial role's permissions (OpenAI parameters, guide, precedents and catalog works) and the `runtime` boundary.

## 1.5.0

- Resolves Spotify playback on demand for visible daily and special editions. Stored editorial identifications remain separate from temporary playback data.
- Removes the legacy generator and adds a protected cleanup procedure with separate dry run, backup, authorized write and verification.
- Updates the API's playback permissions and adds a temporary cleanup role.

## 1.4.3

- The table write-isolation probe now runs its calls one at a time and retries only transient transaction conflicts (up to 3 times, keeping the evidence of each attempt), so conflicts between operations on the same reserved key no longer leave results unclassified. Updates six Lambdas; no changes to IAM, the table, schedulers or the API contract.

## 1.4.2

- Fixes the probe workflows so the matrix and diagnostics are always saved, even when the probe fails, keeping its exit code and telling a probe failure from a storage failure. No application code changes.

## 1.4.1

- Adds a table write-isolation probe that checks the real permissions of each identity without writing: `editorial.ts probe`, the `probe` action of `editorial-load`, the `probe-social` foundation stage and a probe event in the Lambdas with write roles.

## 1.4.0

- Isolates the table: only the project's roles can write items (resource policy), and deletion protection is enabled.
- Adds the `tracks365-editorial-loader` role and the manual `editorial-load` workflow: private inputs in S3, a mandatory backup, and a manifest hash that ties the load to the reviewed dry run.
- The editorial CLI accepts the OIDC credentials of GitHub Actions without a profile.
- Adds the `foundation / update-iam` stage to publish changes to existing boundaries from GitHub Actions.

## 1.3.0

- Adds Instagram, Facebook, and Threads distribution with original artwork and independent per-channel records.
- Adds a CLI for account checks, previews, and isolated publication rehearsals.
- Separates credential synchronization and allows the foundation to be prepared independently of API deployment.
- Fixes the foundation stack description so the plan compares the template without encoding differences.
- Meta and Threads sync runs as a direct `sync-secrets` job, and its errors say whether a secret is missing, empty or malformed.
- Social art for Instagram, Threads and Facebook uses the web's final identity (linen, navy and amber), and the prelaunch announcement shows the slogan only in the footer.
- Distribution records keep the sanitized reason for a Meta or Threads rejection (code, subcode and message), and the CLI and foundation workflows show it, including the new `status-social` stage.
- `check-social` verifies that the Facebook token is a Page token for the configured Page, plus its validity, expiry, permissions and Page tasks, and reports what only a real publication can prove.

## 1.2.0

- Published edition details can include the optional English editorial note, `descriptionEn`.
- The X publication job uses the English note and records its posting state to prevent duplicate posts. The schedule is disabled by default.
- The IAM foundation uses separate permissions boundaries for runtime and delivery roles.

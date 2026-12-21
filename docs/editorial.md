# Editorial model

[Español](editorial.es.md)

Proposals, approvals, date assignments, vetoes and history over the [canonical catalog](catalog.md) (`src/editorial`). The public API only reads the `TRACK` projection, which holds approved editions whose recording has its own playback identification; future dates stay hidden until they start.

## Zero Spotify persistence

Nothing that comes from Spotify (track, artist or album IDs, URIs, URLs, covers, popularity, availability responses) is stored in DynamoDB, files, logs or events. The `TRACK` projection, extraordinary editions and their events keep `workId` and `recordingId`; playback is resolved on demand from own data. Legacy writers (manual loads, replacement, local catalogs) reject inputs with `spotifyTrackId`, `spotifyUrl`, `coverUrl` or `spotifyArtistId`, and uniqueness uses own keys (normalized title and artist).

## Rules

Deterministic rules (policy 1.2): a work appears once per editorial year; 20 days between songs of the same primary artist, with explicit and recorded exceptions; excluded genres; vetoes; no missing data; both notes (Spanish and English) approved. Preferences (album, related artists, yearly frequency) only warn. A date already visible anywhere never changes its song.

## CLI

```bash
node scripts/editorial.ts help
node scripts/editorial.ts propose --work=<id> --local
```

Nothing is saved without `--write`. `--local` works on the files in `.tmp/catalog` and calls no provider; `link` only records the recording's own identification: `--identification=verified`, or `accepted` with `--tolerate=reason,reason` (`duration-unknown`, `duration-mismatch`, `other-version`, `title-mismatch`). It never accepts Spotify IDs, URIs or URLs; changing the identification resets the stored availability. Run `revalidate` to reproject scheduled dates with the current catalog; `catalog.ts` does it after writing.

## Loading an approved schedule

`load` brings an approved schedule (`editions` and `reserve`) into this model through the same use cases: it copies missing works from the `--dir` catalog to the target, proposes, approves, records the `verified` identification of verified recordings, assigns and pins. Reserves end with an approved selection, no date and no notes.

```bash
node scripts/editorial.ts load --file=schedule.json --local            # rehearsal
node scripts/editorial.ts load --file=schedule.json --accept-file=reviews.json --local --write
node scripts/editorial.ts rollback --file=schedule.json --reason=M --local --write
```

- It reads `catalog.json`, `import-run.json` and `spotify-links.json` from `--dir`: it does not resolve sources or call Spotify. A recording whose result is not `verified` gets no identification and its date stays out of the projection. IDs or URLs in older link files are ignored.
- Without `--write`, everything is rehearsed against the real target with writes kept in memory. It exits with code 2 if any date is not publishable or any reserve is not prepared.
- Reviews (for example, low confidence) are only resolved with `--accept-file`, which maps a list of codes to each date or `reserva-N`. A review that shows up at assignment is added to the file and the load is repeated.
- It does not overwrite an existing identification or load a date that is already visible in some time zone: those dates stay blocked and are handled with the editorial commands.
- An unexpected error (network, DynamoDB limits) blocks that step and the load goes on with the rest; the report shows it as `INTERNAL`.
- Each step has an identifier derived from `--run` (the file name by default): repeating the load changes nothing and an interruption is recovered by repeating it. Changing notes under the same `--run` gives `REQUEST_REUSED`; use `revise` for that.
- `rollback` only undoes proposals created by that load, on dates they still hold, with no later revisions and not yet visible; everything else is reported and kept. It does not deactivate the editorial model or delete links, copied works or history. It exits with code 2 if anything was left unreverted. After a rollback, a new load needs another `--run`.

## X notes

Each entry can carry its own English note for X (`xNote`), separate from the site notes. Writing it never changes the entry revision, the site notes, their approvals or the public projection, and it is not needed for an edition to be published.

```bash
node scripts/editorial.ts x-note 2027-01-01 --text="..." --local --write   # proposal, not approved
node scripts/editorial.ts x-note 2027-01-01 --approve --local --write      # only Mati approves
node scripts/editorial.ts x-text 2027-01-01 --local                         # full post, weight, status
node scripts/editorial.ts x-next --local [--from=F] [--count=10] [--json]
```

- `x-note` takes an entry or the date it holds. New text raises the X note version and drops its approval; `--expected-x-revision` guards against overwriting someone else's edit. Approving requires a valid note whose post fits in 280.
- A valid note has 40 to 500 characters, one paragraph, no quotes, hashtags, links, emojis or trailing ellipsis, and is neither the English site note nor a cut of it.
- The approval covers the text, the catalog data of the post, the site notes and the date: if any of them changes, it becomes stale and the post goes back to pending.
- `x-next` lists one post per day starting tomorrow in `America/Argentina/Buenos_Aires`, also future dates, without changing what the public API shows. Each post is `approved`, `pending`, `invalid` (note problems or over 280, shown in full with its weight) or `incomplete` (no edition, no note or missing data). It is ready to schedule only if approved and its edition can be projected; otherwise it says what is missing (for example `sin-enlace-de-spotify`).
- Each post says whether its date is `visible`, `protected` (closed week) or `provisional`.
- `load --x-notes=notes.json` loads `{ "notes": { "YYYY-MM-DD": { "text": "...", "approved": false } } }` as a separate step that never blocks the date. It does not overwrite a different note already stored and only approves what the file marks as `approved`, on a note that was never approved: a stale approval is reported for Mati to review and approve by hand, never renewed from the file.

## Weekly operation

An hourly tick (`src/editorial/tick.ts`, Lambda `tracks365-api-editorial`) runs five steps in a fixed order: close, revalidate, availability, contingency and bank. It writes nothing while `CONFIG/editorial-model` is missing (initial load not done) or while `tick enable` has not been run; a lock prevents two ticks at once, and a step that fails raises a critical alert while the others go on. Steps that depend on a failed or skipped step are skipped too.

```bash
node scripts/editorial.ts tick status
node scripts/editorial.ts tick enable --reason=M --write     # also needs the Scheduler enabled
node scripts/editorial.ts alerts [--status=open|resolved|all]
node scripts/editorial.ts bank [show] | bank set <e1,e2,...> --reason=M --write | bank refresh
node scripts/editorial.ts availability                         # read-only, does not call Spotify
```

- **Weekly close.** By default on Saturday at 20:00 `America/Argentina/Buenos_Aires` (stored in `CONFIG/editorial`); it protects the next Monday to Sunday and is recorded once. A schedule that would close after the Monday becomes visible somewhere (Sunday 10:00 UTC, with a two-hour margin) is rejected. Changing it never removes protection already given.
- **Revalidation.** Each tick reviews the next 30 dates with the same rules as an assignment and keeps one alert per problem: gaps, compromised pinned dates and reviews that are due. It never reschedules.
- **Contingency.** Only on protected dates not yet visible: the scheduled edition if still valid, then the bank in order, then an approved catalog entry (greatest artist separation, oldest approval, id), otherwise nothing is published and an alert is raised. The bank is evaluated in order, one backup at a time, with the rules and a resolution at that moment: `unavailable` or `ambiguous` move on to the next; a technical failure (timeout, rate limit, credentials or outage) stops the date without consuming backups and is retried on the next tick. If the bank yields no usable backup (unavailable, ambiguous, rejected by the rules or an empty bank), it raises the critical alert `bank-exhausted#date` and continues with the approved catalog. The replacement reason records the position of the backup used. It never approves anything, never touches pinned or visible dates and never replaces an edition pending review or with missing pieces. An `unknown` availability never replaces anything.
- **Reserve bank.** Up to seven approved, undated, eligible entries in `BANK/current`; their order is the priority. The tick removes what stopped being eligible and refills from the oldest approvals; `bank set` (Mati only) fixes the order.
- **Autonomous curator.** The last step of the tick (`curate`, `src/curator/autopilot.ts`) keeps a rolling 30-day schedule plus a 7-day cushion without anyone approving songs. At most one date per tick, and only when it is due: the first run, 7 days after the last complete run, or sooner if a gap falls in the next 14 days. It fills only dates with no edition (never pinned, protected or visible ones) and refills the bank when it is short, using the model (`openai/api-key` and `openai/model` in Parameter Store) and MusicBrainz, ListenBrainz and Wikidata for discovery; Spotify is never a source. A proposal that meets the rules, with verified notes in both languages and no open review, is created, approved, identified (`verified`, only if playback resolves on demand) and assigned with the `system` actor; anything that needs a decision stays out and is retried after 6 hours. State lives in `JOB/CURATOR#state`; each order carries a derived `requestId`, so an interrupted run resumes. `tick disable` stops it.
- **Spotify availability.** Assigned dates are checked 72 and 24 hours before they become visible in UTC+14, resolving the song at that moment (AR market) and storing only Daywave's own verdict. `ambiguous` (an uncertain result or a wrong identification) is a separate state: it raises `link-ambiguous#date` for Mati to decide and never withdraws the edition or consumes backups. `unavailable` needs two negatives at least one hour apart; timeouts and server errors are inconclusive, and a 429 while requesting a token or checking a track stops the batch, including with `Retry-After: 0`. A shared block retains the full wait and can only be extended. The budget counts token and track requests, checks time before each call, and defers checks that do not fit. Retries happen in later checks. Each verdict applies only to the current identification of the recording. Confirmed unavailability withdraws the future projection in the same transaction and preserves the assignment and published history.
- **Alerts.** Contingency commits the replacement and its contingency and X change alerts in one transaction. The tick claims pending alerts with version checks and an expiry, records attempts, and distinguishes retryable and permanent failures. Standard SNS can duplicate delivery if it accepts a message and the acknowledgment is lost. Alerts contain dates, IDs and codes.
- **Technical retries.** Scheduler retries delivery once with a maximum age of 15 minutes. The editorial Lambda async queue expires events after 15 minutes and does not retry function errors. A failed step that can record and process its alert remains in the tick report. A failure without that fallback reaches the Lambda technical alarm. The next tick picks up pending work.

## Protected admin API

A separate HTTP API (`365-tracks-admin-api`) exposes the editorial queue, the [catalog](catalog.md#protected-api) and its links, calendar, reserve bank and X preparation under `/api/admin/...` with IAM (SigV4), no CORS and low throttling. `GET /api/admin/x/next` lists the next ten posts with the protection for each date.

Writes take `requestId` and support `dryRun`. Decisions require `reason`. To edit a day, pass `expectedVersion` from the calendar or decision (0 for a day that does not yet exist). Moving an entry between days also requires `expectedSource: { date, version }` for its source day. To record a recording's own identification (`PUT /works/{id}/spotify`), pass the recording ID, `identification` (`verified`, or `accepted` with at least one `tolerate` reason), the work version and `expectedLinkVersion` from the work detail (0 when none exists); if the recording belongs to a date already visible, it also requires `override` and `reason`, because tolerances can change which track is resolved. A Spotify ID, URI or URL in the body returns `400` (zero persistence policy). Entry and X note changes use `expectedRevision` and `expectedXRevision` respectively. To set the bank, use its `expectedVersion` from `GET /bank`. A different version returns `409 VERSION_CONFLICT`. Changing a closed date requires explicit `override` and a reason. Repeating the same authenticated command returns the recorded result and its event ID.

Responses use `{ data, evaluation, eventId }`. `eventId` is null for reads, dry runs and commands that produce no event. Handler errors use `{ error: { code, message, requestId } }` and include `evaluation` where applicable. Reads and dry runs are available before initial load (effective writes return `409 EDITORIAL_MODEL_INACTIVE`).

Special editions: `POST /api/admin/extras` with `requestId`, `reason` (the reason for the request, required), `date`, `publishAt` (UTC instant), `workId`, optional `recordingId`, both notes (`notes: { es, en }`), and optional `ephemerisId`, `guideVersion`, `promptVersion`, `exception` and `accept`. It applies the same rules as a date assignment, records the operator's IAM identity and never changes the daily schedule. A stored special edition is approved and is never edited or removed. `GET /api/admin/extras?year=` (or `from` and `to`) and `GET /api/admin/extras/{date}/{id}` show them, including future ones, with `published`. CLI: `extra-add <date> --work=<id> --publish-at=<instant> --notes-es=... --notes-en=... --reason=...`, `extras --year=<year>` and `extra <date> <id>` (remote only).

Ephemerides and date reservations: `GET /api/admin/events` (filters `from` and `to` together, up to 92 days, `kind`, `priority`, `status`, `artistId`, `workId`), `GET /api/admin/events/{id}` (record, sources, evidence and history) and `GET /api/admin/events/collection` (monthly collection status). `POST /api/admin/events` records an ephemeris by hand with the same model as the collector: `kind`, `label`, the subject (`slug` for manual dates; `artistId`, `workId`, `releaseGroupMbid` or `wikidata` for the rest), the date with its precision (`month`, `day`, `year`, `precision`), `recurrence`, optional `priority: { level, year }` and 1 to 10 `sources: [{ provider, reference, publisher?, aspect? }]`. A social network post is not enough to verify. `PATCH /api/admin/events/{id}` corrects the label, date, entities or mourning flag and adds sources, and in a separate request changes the priority for one editorial year; it never changes the kind, subject or status. The bounded recheck queries providers with a 10-second budget and, if they do not answer, records the check as unavailable without changing the status. `POST /api/admin/events/{id}/verify`, `reject`, `reopen` and `reverify` (bounded recheck of one ephemeris) take `expectedVersion` and a reason. `GET /api/admin/reservations?from=&to=` lists reserved dates, and `PUT` and `DELETE /api/admin/days/{date}/reservation` reserve or release a date with the day's version. Recording an ephemeris never creates a special edition. In an assignment, exceptions E-1 and E-2 require `exception.ephemerisId`. CLI: `AWS_PROFILE=<profile> ADMIN_API_URL=<AdminApiUrl> node scripts/events.ts help` (`list`, `show`, `collection`, `add`, `edit`, `verify`, `reject`, `reopen`, `reverify`, `reservations`, `reserve`, `release`). Collection does not run from the CLI: it runs as a step of the editorial tick.

For API operations, run `AWS_PROFILE=<profile> ADMIN_API_URL=<AdminApiUrl> node scripts/editorial.ts`. The `scripts/x-posts.ts` CLI offers `text --date=DATE`, `next --count=10` and `note <entry>` with the same profile and URL. Writes run as dry runs by default and require `--write` to commit. Use `--local` for in-memory testing or a local DynamoDB endpoint for integration rehearsal. Initial load, rollback and operational controls keep their separate tooling profile.

## Playlist sync and reconciliation

Sync resolves only pending editions at run time and stores, per edition, `{date, special edition, instant, origin}`, with no IDs. If the track is already in the real playlist, it is adopted; two editions with the same track are added once. After an ambiguous write, the next run rereads the playlist, resolves, and adopts or only then adds: it never resends blindly. Since the previous ID is not stored, nothing is ever removed automatically: a registered edition that no longer appears is reported as drift for manual review and is not re-added on its own.

## Operational limits

- From the first successful date assignment on, `load-track`, `edit-description`, reindex, repair and removal of tracks are disabled for that table.
- The main path loads editions straight into this model. Dates loaded outside it (the fallback load with `load-track`) block assignments in their year, and there is no adoption command yet: that fallback cannot move to this model until `editorial adopt` is built.
- A veto that reaches more than 8 scheduled dates is saved first and withdraws them one by one; if that is interrupted, run `revalidate`.
- A work with editorial references cannot be merged away.
- Deploy the new application and disable table writes for identities used by historical executables before the first editorial write. Older code can write without checking the marker. Use a separate identity for the updated editorial loader.
- Deploy the foundation (IAM) before the application: track creation needs `dynamodb:ConditionCheckItem`.

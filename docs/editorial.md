# Editorial model

[Español](editorial.es.md)

Proposals, approvals, date assignments, vetoes and history over the [canonical catalog](catalog.md) (`src/editorial`). The public API only reads the `TRACK` projection, which holds approved editions with a Spotify link; future dates stay hidden until they start.

## Rules

Deterministic rules (policy 1.2): a work appears once per editorial year; 20 days between songs of the same primary artist, with explicit and recorded exceptions; excluded genres; vetoes; no missing data; both notes (Spanish and English) approved. Preferences (album, related artists, yearly frequency) only warn. A date already visible anywhere never changes its song.

## CLI

```bash
node scripts/editorial.ts help
node scripts/editorial.ts propose --work=<id> --local
```

Nothing is saved without `--write`. `--local` works on the files in `.tmp/catalog` and calls no provider; `link` only records a Spotify reference. Run `revalidate` to reproject scheduled dates with the current catalog; `catalog.ts` does it after writing.

## Loading an approved schedule

`load` brings an approved schedule (`editions` and `reserve`) into this model through the same use cases: it copies missing works from the `--dir` catalog to the target, proposes, approves, records verified links, assigns and pins. Reserves end with an approved selection, no date and no notes.

```bash
node scripts/editorial.ts load --file=schedule.json --local            # rehearsal
node scripts/editorial.ts load --file=schedule.json --accept-file=reviews.json --local --write
node scripts/editorial.ts rollback --file=schedule.json --reason=M --local --write
```

- It reads `catalog.json`, `import-run.json` and `spotify-links.json` from `--dir`: it does not resolve sources or call Spotify. A link that is not `verified` is not recorded and its date stays out of the projection.
- Without `--write`, everything is rehearsed against the real target with writes kept in memory. It exits with code 2 if any date is not publishable or any reserve is not prepared.
- Reviews (for example, low confidence) are only resolved with `--accept-file`, which maps a list of codes to each date or `reserva-N`. A review that shows up at assignment is added to the file and the load is repeated.
- It does not overwrite a different existing Spotify link or load a date that is already visible in some time zone: those dates stay blocked and are handled with the editorial commands.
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
- Protected and provisional dates are not told apart yet: that comes with the weekly close.
- `load --x-notes=notes.json` loads `{ "notes": { "YYYY-MM-DD": { "text": "...", "approved": false } } }` as a separate step that never blocks the date. It does not overwrite a different note already stored and only approves what the file marks as `approved`, on a note that was never approved: a stale approval is reported for Mati to review and approve by hand, never renewed from the file.

## Operational limits

- From the first successful date assignment on, `load-track`, `edit-description`, reindex, repair and removal of tracks are disabled for that table, and replenishment fails before calling any provider.
- The main path loads editions straight into this model. Dates loaded outside it (the fallback load with `load-track`) block assignments in their year, and there is no adoption command yet: that fallback cannot move to this model until `editorial adopt` is built.
- A veto that reaches more than 8 scheduled dates is saved first and withdraws them one by one; if that is interrupted, run `revalidate`.
- A work with editorial references cannot be merged away.
- Deploy the new application before the first assignment on a deployed table: older code writes without checking the block.
- Deploy the foundation (IAM) before the application: track creation needs `dynamodb:ConditionCheckItem`.

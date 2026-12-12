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

## Operational limits

- From the first successful date assignment on, `load-track`, `edit-description`, reindex, repair and removal of tracks are disabled for that table, and replenishment fails before calling any provider.
- The main path loads editions straight into this model. Dates loaded outside it (the fallback load with `load-track`) block assignments in their year, and there is no adoption command yet: that fallback cannot move to this model until `editorial adopt` is built.
- A veto that reaches more than 8 scheduled dates is saved first and withdraws them one by one; if that is interrupted, run `revalidate`.
- A work with editorial references cannot be merged away.
- Deploy the new application before the first assignment on a deployed table: older code writes without checking the block.
- Deploy the foundation (IAM) before the application: track creation needs `dynamodb:ConditionCheckItem`.

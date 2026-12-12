# Canonical music catalog

[Español](catalog.es.md)

Identifies songs by title and artist using MusicBrainz, ListenBrainz and Wikidata, recording the provenance of each value. It does not depend on Spotify, on editorial selection or on publishing (`src/catalog`).

## Model

| Entity    | Partition | Contents                                                                     |
| --------- | --------- | ---------------------------------------------------------------------------- |
| Work      | `WORK`    | Title, credits, recordings, album and year, genre, recognition, review cases |
| Artist    | `CATART`  | Name, MBID and relations                                                     |
| Reference | `XREF`    | MBID, ISRC, title or name pointing to a work or artist                       |

Own identifiers do not change when a work is linked, corrected or enriched. Without a MusicBrainz work the identity is provisional. A missing value stays empty; a disagreement becomes a review case; a technical failure is neither stored nor allowed to replace existing data.

Album and year come from a rule over official releases (no compilations, live albums, remixes or demos). Editorial data and corrections take precedence over the rule.

Album, year and confidence describe the chosen recording. The first single, the Wikidata date or an earlier recording are kept as separate data.

## Review cases and confidence

Each case is missing identification data, a discrepancy or complementary information; complementary information never blocks, and neither does missing Wikidata, ListenBrainz or genre data. Confidence is given separately for work, recording, album, year and recognition.

An editorial recording MBID is a hint: it is rejected when it is another song, another artist, another version (live, mix, extended) or only has unofficial or third-party releases. Duration never rejects it.

ListenBrainz listen counts are per recording. The title figure adds the recordings found for the same artist and the rank uses the most played one; there is no per-work figure.

## Spotify links

Kept apart from the catalog (`src/links`): only ID, URL and verdict (`verified`, `review`, `not-found`, `error`). Search goes by ISRC and then by title and artist; a different version, a different duration or an unplayable track is left for review.

## Usage

```bash
export DAYWAVE_CONTACT=<email or URL>    # MusicBrainz requires identification
export LISTENBRAINZ_TOKEN=<token>        # optional; without it there is no artist ranking
node scripts/catalog.ts help
node scripts/catalog.ts add --title="..." --artist="..." --write
node scripts/catalog.ts import resolve --file=schedule.json --spotify --write
node scripts/catalog.ts import report --out=report.md
```

It works only locally: a file under `.tmp/catalog/` or DynamoDB Local (`--dynamodb-endpoint`, loopback). Nothing is saved without `--write`. `--spotify` needs `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET`, or `AWS_PROFILE` to read them from Parameter Store.

Sources are queried at one request per second, with bounded retries and a disk cache, so an interrupted import can be resumed. If a provider answers with a block, it is not retried.

## Current limitations

The Spotify link provider does not pace or budget requests; it only stops calling after a quota limit within one process and does not share that block across processes. It is not ready for production use, and repeated full imports with shared credentials should be avoided.

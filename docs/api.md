# API reference

[Español](api.es.md)

## Routes

Public, read-only, unauthenticated API. Explicit routes, no wildcards. Editorial operations go through a separate API with IAM authorization ([editorial model](editorial.md#protected-admin-api)).

| Method | Path                              | Description                                  |
| ------ | --------------------------------- | -------------------------------------------- |
| GET    | `/api/tracks/today`               | Track for today in the requested zone        |
| GET    | `/api/tracks/:date`               | Track for a date (`YYYY-MM-DD`)              |
| GET    | `/api/tracks/:date/spotify`       | Spotify playback for that track              |
| GET    | `/api/tracks/:date/cover-art`     | MusicBrainz album of that track (its cover)  |
| GET    | `/api/tracks`                     | History, newest first, cursor-paginated      |
| GET    | `/api/extras`                     | Published special editions, cursor-paginated |
| GET    | `/api/extras/:date/:id`           | One published special edition                |
| GET    | `/api/extras/:date/:id/spotify`   | Spotify playback for that special edition    |
| GET    | `/api/extras/:date/:id/cover-art` | MusicBrainz album of that special edition    |

All routes accept `timezone` (optional): an IANA time zone name such as `Europe/Madrid`. It defaults to `UTC` when omitted. It decides which dates are already public for that caller, so `today` is the caller's local date and neither a direct query, the history nor a cursor ever returns a later date. Offsets such as `+03:00`, unknown zones and an empty value are rejected with `INVALID_QUERY_PARAMETER`.

Success responses:

```jsonc
// GET /api/tracks/today, GET /api/tracks/:date
{ "data": { "date": "2027-01-01", "title": "...", "artist": "...", ... } }

// GET /api/tracks?limit=30&cursor=...
{ "data": [ ... ], "pagination": { "limit": 30, "nextCursor": "..." } } // nextCursor is null on the last page
```

Tracks and special editions carry only Daywave's own editorial data: no Spotify ID, URL or cover. Published detail responses (`GET /api/tracks/:date`) include `descriptionEn` when the edition has an English editorial note. It conveys the same reason for choosing the song as `description`, the Spanish note. The same publication visibility rules apply. [X posts](x-posts.md).

Special editions are extra songs for a date, outside the daily track; the `/api/tracks` routes never include them. Each one becomes public at its own absolute instant (`publishAt`, ISO 8601 UTC) for every caller, so these routes take no `timezone`. They return `{ date, id, publishAt, title, artist, album, releaseYear, description, descriptionEn }`, never the request reason or other admin data. The list is ordered by `publishAt`, newest first. An unknown, future or incomplete edition gets the same `404 EXTRA_NOT_FOUND`.

`GET /api/tracks/:date/spotify` and `GET /api/extras/:date/:id/spotify` follow the same visibility rules as the detail routes (including `timezone` for daily tracks) and return the same `404` when the edition is not public. They resolve the track on demand from the edition's own data:

```jsonc
{ "data": { "spotifyTrackId": "...", "spotifyUrl": "https://open.spotify.com/track/..." } }
```

The response carries `Cache-Control: no-store`. When there is no available, unambiguous match, or Spotify does not respond, the response is `503 PLAYBACK_UNAVAILABLE` with a generic message; clients may retry later.

Daywave stores no data that comes from Spotify (IDs, URLs, covers, raw availability or API responses) in its database, files or logs; it keeps only its own verdicts (whether the identified recording was playable at the last check). In the API, the only copy is an in-memory cache in each instance (`src/links/resolution-cache.ts`): an available match for up to 10 minutes and a negative verdict (no match, not playable or ambiguous) for up to 2 minutes, never technical failures, lost with the instance. These are the minimum lifetimes that still avoid one Spotify search per view, under the temporary caching allowed by Spotify's Developer Terms (IV.3(2)(a) and IV.3(1)(a)).

`GET /api/tracks/:date/cover-art` and `GET /api/extras/:date/:id/cover-art` follow the same visibility rules and return `{ "data": { "releaseGroupMbid": "..." } }`: the MusicBrainz release group that the catalog's album and year rule chose for the edition's recording, only when its title matches the edition's album (ignoring case, accents and punctuation). The image is the release group's front on Cover Art Archive. Without a confirmed album the response is `404 COVER_ART_NOT_FOUND`; a catalog read failure is `503 COVER_ART_UNAVAILABLE`. Nothing comes from Spotify. The site serves the cover in its link previews and the social art puts it on the sleeve.

`limit` is an integer between 1 and 100 (default 30). `cursor` is opaque: request the next page with the `nextCursor` you received.

Errors returned by the handler always use this shape:

```json
{
  "error": {
    "code": "TRACK_NOT_FOUND",
    "message": "No track published for 2027-01-01",
    "requestId": "..."
  }
}
```

| Code                      | HTTP | When                                               |
| ------------------------- | ---- | -------------------------------------------------- |
| `INVALID_DATE`            | 400  | `:date` is not a valid calendar date               |
| `INVALID_QUERY_PARAMETER` | 400  | Invalid `limit`, `cursor` or `timezone`            |
| `INVALID_EXTRA_ID`        | 400  | `:id` is not a special edition ID                  |
| `TRACK_NOT_FOUND`         | 404  | No track for that date                             |
| `EXTRA_NOT_FOUND`         | 404  | No published special edition with that date and ID |
| `ROUTE_NOT_FOUND`         | 404  | Unknown route or method in the handler             |
| `INTERNAL_ERROR`          | 500  | Unexpected error (no internal details)             |
| `PLAYBACK_UNAVAILABLE`    | 503  | Playback could not be resolved right now           |

`TRACK_NOT_FOUND` is also the expected answer for `today` before launch, for future dates and on days whose track is not published yet; clients treat it as "no track yet", not as a failure.

API Gateway only declares these seven `GET` routes, with no catch-all. Any other path or method never reaches the Lambda: API Gateway itself answers `404` with `{"message":"Not Found"}`, without the shape above. The exception is a CORS preflight (`OPTIONS` with `Origin` and `Access-Control-Request-Method`) when `CORS_ALLOWED_ORIGINS` is set: API Gateway answers it with the configured CORS headers. `ROUTE_NOT_FOUND` is only returned when the handler is invoked directly (for example with `npm run invoke`).

Contract types live in `src/api/contracts.ts`. Editions are managed with the [editorial model](editorial.md).

## Configuration

No variable holds a secret. Spotify credentials live in Parameter Store (SecureString, prefix `/tracks365`) and are read only by the backend Lambdas. The OpenAI parameters remain only for the retired generator role until the foundation change that removes it; see [DEPLOYMENT.md](../DEPLOYMENT.md).

| Variable (CDK context)                        | Default | Description                                                                                                        |
| --------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------ |
| `CORS_ALLOWED_ORIGINS` (`corsAllowedOrigins`) | empty   | Comma-separated allowed origins. Empty = no CORS. `*` is rejected; `https` only (`http` for localhost)             |
| `PLAYLIST_SYNC_TIME_UTC`                      | `12:30` | UTC time of the playlist sync; must be 12:00 or later                                                              |
| `PLAYLIST_SCHEDULE_ENABLED`                   | `false` | Enables the playlist sync schedule                                                                                 |
| `USE_DEV_FIXTURES`                            | —       | Local only: `true` serves fictional tracks instead of an empty repository; ignored when `TRACKS_TABLE_NAME` is set |
| `TRACKS_TABLE_NAME`                           | —       | Set by the stack on each Lambda; when present, DynamoDB is used                                                    |

CDK context (`-c key=value`) takes precedence over environment variables. Copy `.env.example` to `.env` (ignored by Git) for local use.

## Local development and commands

```bash
npm ci                 # install dependencies
npm run lint           # ESLint
npm run format         # Prettier (writes); format:check only verifies
npm run typecheck      # tsc --noEmit
npm test               # Vitest (unit tests, no Docker)
npm run test:integration  # repository against DynamoDB Local, see TESTING.md
npm run build          # bundle each Lambda into dist/ with esbuild
npm run synth          # build + cdk synth (no lookups, no AWS access)
npm run check          # lint + format:check + typecheck + test + synth
```

### Running locally

```bash
npm run invoke -- GET /api/tracks/today
npm run invoke -- GET "/api/tracks?limit=2"
npm run invoke -- GET /api/tracks/2027-02-30
npm run invoke -- GET /api/tracks/YYYY-MM-DD/spotify
```

Invokes the real handler with an API Gateway v2 event and fictional data, without AWS or an HTTP server. Playback routes use a simulated resolver with a synthetic ID: Spotify is never called locally. `--now=<ISO instant>` fixes the handler clock (local only).

# X posts

[Español](x-posts.es.md)

Daywave shares each daily edition on X. A post explains why Daywave chose that song for that day.

## Format (final decision)

```
{title} · {artist} ({year})

{English X note}

#{Artist} #{Album} #{Song}
https://daywave.matiasgaleano.dev/tracks/YYYY-MM-DD
```

- **Header:** song title, artist and release year from the catalog.
- **Note:** the edition's X note (`xNote`), a short hand-written English piece of its own, approved by Mati. It is not a cut of the site notes, which stay as they are. No AI-generated text and no generic description of the song. See [editorial model](editorial.md#x-notes).
- **Hashtags:** artist, album and song, in that order, without repeats. See the rules below.
- **Link:** the permanent edition URL, always last, so X renders its Player Card.
- Posts are in English, without emojis and without generic hashtags.

The implementation is `src/x-posts/post-text.ts` (`composeXPost`), covered by `test/x-posts/post-text.test.ts`.

## Hashtag rules

Hashtags are deterministic and use only the catalog metadata:

1. Trailing version suffixes are dropped (`- Remastered`, `(Mono)`, `[2015 Mix]`), unless nothing would remain.
2. Apostrophes are removed (`Don't` → `Dont`) and any other non-alphanumeric character splits words.
3. Each word gets an uppercase first letter and keeps the rest as written (PascalCase: `Definitely Maybe` → `#DefinitelyMaybe`, `OutKast` → `#OutKast`). Accented letters are kept.
4. A value without letters, such as the album `1989` or `21`, has no hashtag.
5. A repeated hashtag (ignoring case) is dropped, keeping the first. If none remains, the hashtag line is left out and the link stays after the blank line.

## Length

- X allows 280 weighted characters. Each URL counts as 23. Latin letters, including accented ones, and `·` count as 1. Most other scripts count as 2.
- Nothing is ever cut. If the complete post does not fit, `composeXPost` returns `TOO_LONG` with the full text and its weight, so the note can be rewritten; it is never posted.
- The editorial CLI (`x-text`, `x-next`) shows each post with its weight and status before it is scheduled.

- The permanent edition link is the only URL allowed. If the note or metadata contains an additional link, the entire post is blocked.

## Operations

- In X Developer Console, confirm that @daywave365’s app uses OAuth 1.0a with **Read and write** permissions. Under **Keys and tokens**, obtain the **Consumer Key** and **Consumer Secret**. Generate the **Access Token** and its **Secret** after saving the permission.
- Run `bash scripts/setup-github-secrets.sh --x` from the repository root. The script reads the four values without echo and stores them in the GitHub `secrets` environment.
- Once the workflow and role are deployed, run `sync-secrets` from `main`. It checks the account with `GET /2/users/me` before writing the four Parameter Store entries. An operator can repeat the check with `node scripts/x-posts.ts verify-identity` and an authorized profile. Its first step also requires `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` and `SPOTIFY_REFRESH_TOKEN` in the `secrets` environment.
- `node scripts/x-posts.ts status --date=YYYY-MM-DD` reads the status. `publish --date=YYYY-MM-DD` previews the post and requires `--write` to send it. `reconcile --date=YYYY-MM-DD` looks up the edition URL in the account’s own posts and updates the state. `delete --date=YYYY-MM-DD --write` deletes the stored post for that date.
- Add the English note by manual load or import, or use `node scripts/maintenance.ts edit-description --date=YYYY-MM-DD --description-file=note.txt --english`. Editing requires `--write` to persist. `node scripts/catalog.ts status` reports X posting issues for the catalog window.
- Automatic posting is off. The bot still composes from `descriptionEn`; it has to switch to the approved `xNote` before it is ever turned on. Since it shares the composer, editions it used to block for repeated or letterless hashtags (self-titled albums, a single named like its song) would now go out with fewer hashtags. An approved `xNote` does not go stale if the format or hashtag rules change later.
- If the send result is uncertain, reconcile using the edition URL. The bot waits 15 minutes before considering a retry and requires a complete read of the time window. After correcting an edition blocked by local validation, run `publish` again to revalidate it.

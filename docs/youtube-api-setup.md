# YouTube Data API v3 setup

`vidpub` uploads to YouTube through the official API (no browser automation), which
needs an OAuth Desktop client from your own Google Cloud project. One-time setup:

## 1. Create the OAuth client

1. Open <https://console.cloud.google.com/> and create (or pick) a project.
2. **APIs & Services → Library → YouTube Data API v3 → Enable.**
3. **APIs & Services → OAuth consent screen:**
   - User type: External
   - Add the scopes `.../auth/youtube.upload` and `.../auth/youtube.readonly`
   - Add your own Google account under **Test users**
4. **APIs & Services → Credentials → Create credentials → OAuth client ID → Desktop app.**
5. Copy the client ID and client secret.

## 2. Give the credentials to vidpub

Preferred (nothing on disk in the repo):

```bash
export GOOGLE_CLIENT_ID="....apps.googleusercontent.com"
export GOOGLE_CLIENT_SECRET="...."
```

Or put them in `.env` in the directory you run `vidpub` from (gitignored), or in
`~/.vidpub/.env` so they work from any directory:

```bash
GOOGLE_CLIENT_ID="....apps.googleusercontent.com"
GOOGLE_CLIENT_SECRET="...."
```

Or persist them as JSON (file is created 0600, gitignored):

```bash
mkdir -p ~/.vidpub && cat > ~/.vidpub/credentials.json <<'JSON'
{ "google": { "clientId": "....apps.googleusercontent.com", "clientSecret": "...." } }
JSON
chmod 600 ~/.vidpub/credentials.json
```

## 3. Authorise once

```bash
vidpub auth youtube
```

This starts a loopback listener on `127.0.0.1`, opens your default browser, and stores
the refresh token in `~/.vidpub/credentials.json`. Pick the channel you want to publish
to on the Google consent screen.

On a headless machine, set `VIDPUB_NO_BROWSER=1` to print the authorisation URL instead
of opening a browser (the same machine must still be able to reach `127.0.0.1`).

```bash
vidpub status youtube      # {"ok":true,"data":{"authed":true,...}}
```

## 4. Publish

```bash
vidpub publish -p youtube --video ./demo.mp4 --title "Title" --desc "Body" \
  --tags "AI,oss" --cover ./cover.png --mode draft
```

Mode mapping (YouTube has no drafts):

| mode | visibility | status | url |
| --- | --- | --- | --- |
| `draft` | private | `draft_saved` | Studio edit link |
| `review` | private | `ready_for_review` | Studio edit link |
| `publish` | public | `published` | `https://youtu.be/<id>` |

## Limits and gotchas

- **Quota:** every upload costs 1600 units; the default project quota is 10,000/day
  (≈6 uploads). `quotaExceeded` is reported as a clear error, not a stack trace.
- **Unverified apps can only upload private videos.** Finish OAuth verification
  (or keep using `draft`/`review`) before expecting public uploads from the API.
- **Testing-mode consent screens expire refresh tokens after 7 days.** Move the app to
  "In production" (verification may be required) to avoid re-running `vidpub auth youtube`
  every week.
- **Thumbnails** need a verified channel and an image under 2 MB; failures are logged as
  warnings and never abort the upload.
- **Scopes:** `youtube.upload` is enough for uploads; `youtube.readonly` is only used to
  sanity-check the channel. Revoke anytime at <https://myaccount.google.com/permissions>.

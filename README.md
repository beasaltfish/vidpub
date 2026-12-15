# vidpub

Agent-native multi-platform video publishing CLI / MCP server. One command fills a
video, title, caption, tags and cover into a platform's creator console — and by
default it only saves a draft instead of hitting publish for you.

- CLI first, MCP is a thin forwarder; all logic lives in `src/core/` and `src/adapters/`
- stdout is exactly one JSON object, every log goes to stderr — built for agents and pipelines
- Patchright + local Chrome + persistent profile, isolated per `platform/account`
- No captcha solving, no QR bypass: hit a wall and it screenshots the page, then returns
  `needs_auth` / `needs_captcha` for a human to handle

## Quick start

```bash
bun install
bun run src/cli.ts --help                 # or `bun link` once, then use `vidpub`

# 1. Log in (opens a visible window; profile lives in ~/.vidpub/profiles/<platform>/<account>)
vidpub auth xhs

# 2. Check the stored session
vidpub status xhs

# 3. Save a draft (default mode)
vidpub publish -p xhs --video ./demo.mp4 --title "Title" --desc "Body" --tags "AI,oss" --mode draft
vidpub open xhs                           # same profile → 发布笔记 ▾ → 草稿箱

# 4. Multi-platform manifest
vidpub publish --manifest examples/job.mock.json
```

`--mode review` fills the form and stops before the publish button, leaving the window
open for a human. `--mode publish` actually publishes.

Full I/O contract, status handling and manifest schema: **[SKILL.md](./SKILL.md)**.

## Platforms

| Platform | Auth | draft | review / publish | Notes |
| --- | --- | --- | --- | --- |
| `mock` | local marker | ✅ | ✅ | Offline, drives the end-to-end tests |
| `xhs` 小红书 | ✅ verified | ✅ verified | review verified, publish untested | Drafts are browser-local; title capped at 20 chars |
| `wechat` 视频号 | logged-out path verified | needs calibration | needs calibration | Browser adapter; selectors need a login to confirm |
| `youtube` | OAuth (needs your GCP client) | = private upload | implemented, untested | Data API v3, no browser. See `docs/youtube-api-setup.md` |
| `youtube-browser` | Studio login | not supported | experimental | Fallback via YouTube Studio UI |
| `instagram` | browser login | not supported | experimental | Web uploader; API path planned |

Modes are not cosmetic: `draft` never touches the publish button, `review` hands the
last click to a human, `publish` is the only fully automatic path.

### YouTube specifics

YouTube has no drafts, so the API adapter maps modes onto visibility:

- `draft` → uploads as **private**, returns `draft_saved` with a Studio edit URL
- `review` → uploads as **private**, returns `ready_for_review` with the Studio URL
- `publish` → uploads as **public**, returns `https://youtu.be/<id>`

Quota is 1600 units per upload against a default 10,000/day (≈6 uploads/day). An
unverified OAuth app can only upload private videos; see `docs/youtube-api-setup.md`.

## Development

```bash
bun test                              # 20 tests: mock chain, JSON contract, credentials, metadata
VIDPUB_BROWSER_SMOKE=1 bun test       # adds a real Chrome + persistent profile smoke test
./node_modules/.bin/tsc --noEmit

bun run scripts/inspect-elements.ts wechat   # dump buttons/inputs after a UI change
bun run scripts/xhs-verify-draft.ts          # read back the latest 小红书 draft
bun run scripts/review-hold.check.ts         # review keeps the window, draft closes it
```

## Security

- Profiles and screenshots live under `~/.vidpub/`, never in the repo.
- Credentials (Google / R2 / Meta) come from real environment variables, `<cwd>/.env`,
  `~/.vidpub/.env`, or `~/.vidpub/credentials.json` (mode 0600) — in that order. The repo
  only ships `.env.example` key names; `.env` itself is gitignored.
- One profile can only be used by one process: a second run fails with a clear lock error.

## Layout

```
src/cli.ts          CLI entry (auth / status / open / publish)
src/mcp.ts          MCP stdio server (vidpub_status / vidpub_auth / vidpub_publish)
src/core/           types + zod schemas, paths, logging, Patchright browser, runner, credentials
src/adapters/       base interface + registry, shared dom helpers, mock / xhs / wechat / youtube / instagram
docs/               plan and platform evaluations
```

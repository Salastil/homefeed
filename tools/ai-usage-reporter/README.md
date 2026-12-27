# AI usage reporter

Feeds the **AI Usage** widget (the Claude / Antigravity group in the ticker strip): Claude's
5-hour and weekly limits and Antigravity's model quotas, each with the time left until it
resets.

Those numbers can only be read with the account's own sign-in, which lives on the machine
that runs Claude Code and Antigravity, not on the homefeed server. So this script runs on
*that* machine, reads the access token each tool already keeps on disk, asks the provider
for the account's usage, and posts the answer to homefeed. The sign-in never leaves the
machine and the script never refreshes it (refreshing would rotate the refresh token and
sign the tool out). If a tool hasn't run for a while and its token has expired, that
provider is skipped until the tool runs again; the ticker shows the last report faded once
it is more than 20 minutes old, and any window whose reset time has passed drops to 0%.

| Provider | Where the sign-in is read | What is asked |
| --- | --- | --- |
| Claude | `~/.claude/.credentials.json` | `GET https://api.anthropic.com/api/oauth/usage` (what `/usage` shows) |
| Antigravity | newest `~/.t3/userdata/providers/antigravity/*/antigravity-acp/antigravity-oauth-token` | `loadCodeAssist` then `fetchAvailableModels` on `daily-cloudcode-pa.googleapis.com` |

## Homefeed endpoints

| Route | Auth | |
| --- | --- | --- |
| `POST /api/widget/aiusage/claude` | `Authorization: Bearer <ingest token>` | body: the `/api/oauth/usage` JSON, as returned |
| `POST /api/widget/aiusage/antigravity` | same | body: the `fetchAvailableModels` JSON (only `models[*].displayName/modelProvider/quotaInfo` are read) |
| `GET /api/widget/aiusage` | public | what the ticker draws |
| `GET /api/admin/widget/aiusage` | admin key | ingest token + last reports |
| `POST /api/admin/widget/aiusage/token` | admin key | new ingest token (the old one stops working) |
| `DELETE /api/admin/widget/aiusage/:provider` | admin key | drop a provider from the ticker until it reports again |

The parsing lives in `backend/src/widgets/aiusage/normalize.ts`, so when a provider changes
its response only the server needs updating.

## Install (systemd user timer, every 5 minutes)

1. Admin -> Widgets -> **AI Usage** -> Copy the ingest token, then:

   ```bash
   mkdir -p ~/.config/homefeed && install -m 600 /dev/stdin ~/.config/homefeed/usage-token <<< 'PASTE-TOKEN'
   ```

2. Check it: `node tools/ai-usage-reporter/report-ai-usage.mjs --dry-run` (prints, posts nothing),
   then without `--dry-run`.

3. Install the timer (the unit runs the script from this checkout; edit `ExecStart` if the
   repo lives elsewhere):

   ```bash
   cp tools/ai-usage-reporter/homefeed-ai-usage.{service,timer} ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now homefeed-ai-usage.timer
   journalctl --user -u homefeed-ai-usage -n 20   # its log
   ```

Settings (environment, all optional): `HOMEFEED_URL` (default `http://localhost:3000`),
`HOMEFEED_USAGE_TOKEN` / `HOMEFEED_USAGE_TOKEN_FILE`, `CLAUDE_CREDENTIALS`,
`ANTIGRAVITY_TOKEN_FILE`, `AI_USAGE_PROVIDERS` (default `claude,antigravity`).

## Known limits

- Both usage APIs are undocumented (they are what the tools themselves call) and can change
  without notice. A change shows up as `400` from homefeed or an error in the journal.
- Antigravity's API needs a client that names itself Antigravity in its User-Agent to hand
  out the account's project; the script does.
- Antigravity doesn't publish its window lengths, so its bars have no "how far through the
  window" mark. Claude's 5h / weekly bars do (the thin vertical line).
- An unused Antigravity pool's reset time just rolls forward with the clock, so the ticker
  only shows a countdown for pools that have been used.

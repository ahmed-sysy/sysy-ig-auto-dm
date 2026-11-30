# Sysy IG Auto-DM — A ManyChat alternative on Cloudflare Workers and Meta's official API

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Meta Official API](https://img.shields.io/badge/API-Meta%20Graph%20v26.0-1877F2.svg)](#)

An open-source cloud system that responds to Instagram comments and sends private messages, including a **generic template card with a button** when appropriate. It can run around the clock without your computer, subject to Cloudflare plan limits. Rules are managed through **Google Sheets**, without changing code or requiring a `media_id` for every new Reel.

For a detailed step-by-step guide, troubleshooting prompt, and comparison, see the [original Arabic-language guide](https://www.prceg.com/2026/11/instagram-auto-dm.html).

---

## Key features

- **Cloudflare plan:** The project can be used within the free Workers, Durable Objects, and KV allowances. Check your account's current quotas and pricing; charges may apply if you exceed them.
- **Official Meta API:** Uses Graph API with an access token, defaulting to `v26.0`. Before deployment, verify API version support, permissions, account type, and app review requirements for your Meta product.
- **DM button card:** When a message includes a link and fits the template, it is sent as a card with a button. If the message is too long, the full text is sent instead of being truncated. Check Meta's supported formats and limits for your account.
- **Automatic Reel discovery:** Scans Reels across pages in rotation and accepts recent comments even on older Reels. The safety window is six days and 23 hours after the comment; a `media_id` is not required for each new post.
- **Deduplication and safety limits:**
  - Stores processed comment IDs and users per Reel in a Durable Object and coordinates scheduled and manual runs. The processed-comment list retains up to 3,000 IDs.
  - Skips your own comments and comments you have already replied to manually.
  - Defaults to at most five sends per run and 60 DMs per hour, with a 15-minute cooldown on Meta rate-limit signals (`#4`, `#17`, `#32`, and `#613`).
- **Dashboard:** View delivery status, alerts, incoming comments, and review items; pause or resume automation; test rules; and see statistics.
- **Comment webhook:** Accepts signed Meta notifications into a persistent queue. A webhook does not replace a scheduled scan as a fallback.
- **Cron is disabled by default:** Enable it only after setup and safe testing.
- **Varied public replies:** Randomly selects a public comment reply from the `PUBLIC_REPLIES` array.

---

## Dashboard and notifications

After deployment, open the Worker's root URL (`/`) and enter `ADMIN_SECRET` in the connection dialog. The secret remains in the tab's memory only until reload; do not put it in a URL, share it, or use the dashboard on an untrusted device.

The Activity page shows rejected and uncertain sends. **Check Meta before allowing an uncertain send to be retried:** retrying a message that was delivered can create a duplicate. Pause stops scheduled, manual, and webhook-triggered live sends once any in-progress run finishes; if the coordinator reports that it is busy, try again. Resume also clears a halt caused by authorization errors, so fix the problem first.

The rule tester and safe preview do not send messages. Add a separate Sheet row for each keyword or Reel-specific message; the first matching row wins. Enter a Reel ID in the tester to preview a Reel-specific rule.

### Comment webhook

1. Set the Cloudflare secrets `META_APP_SECRET` (your Meta app secret, **not** the access token) and `WEBHOOK_VERIFY_TOKEN` (a random secret value you choose), for example with `npx wrangler secret put META_APP_SECRET` and `npx wrangler secret put WEBHOOK_VERIFY_TOKEN`. Redeploy if needed.
2. In Meta's Webhooks settings, set `https://YOUR_WORKER_HOST/webhook` as the callback URL and use the same verify token. Subscribe the account/app to `comments`, and review the permissions and login-specific setup required by Meta. Test with a test account before going live. A **Configured** label only means the secrets are present; it does not prove that the Meta subscription works.
3. The Worker verifies HMAC SHA-256 against the raw request body before accepting events for `IG_USER_ID`. A Durable Object uses a bounded queue of 1,000 events and limited retries. Events may arrive late or more than once, and ineligible comments and Reels are ignored. Ambiguous sends are not automatically retried. If the queue is full or the coordinator is busy, the Worker returns HTTP 503 so Meta can retry according to its own policy; delivery is not guaranteed. Send limits and cooldowns remain in force. An event is removed after seven days or five failed attempts, with an alert. Enable Cron as a fallback after testing, because a webhook alone does not guarantee complete coverage.

> **Live-send warning:** Once a working webhook is subscribed, incoming events can trigger real sends even if Cron remains disabled. Review the rules and perform safe tests before completing the subscription.

### Statistics and alerts

Daily totals start when this version is installed and are retained for up to 30 days in UTC; no earlier history is available. **Sent** means Meta accepted the send, not that it was read or finally delivered. **Skipped** counts processing attempts, so the same comment may be counted across multiple runs. **Errors** counts run warnings and errors, not unique users. These totals are approximate and may omit work interrupted before its summary was recorded.

Alerts appear in the dashboard. Browser notifications require permission and work only while the tab is open, connected, and visible. The **Check connection** button performs a manual token check; it does not continuously monitor token expiration.

Optionally set `ALERT_WEBHOOK_URL` as a secret to an HTTPS endpoint you trust and control. It receives a JSON POST containing `type`, `text`, and `content`; test compatibility with your provider. An alert of the same type is attempted at most once per 30 minutes, with no guaranteed delivery or background retry. Do not use an untrusted URL: hostname checks cannot prevent every DNS-rebinding risk. Alert payloads do not contain comment text or the access token.

---

## Repository structure

```text
├── public/                   # Static dashboard
├── worker.js                 # Worker and coordinating Durable Object
├── wrangler.jsonc            # Workers, Cron, Durable Object, and KV configuration
├── ig_rules_template.csv     # Rules template for import into Google Sheets
├── LICENSE                   # MIT license
├── test/                     # Node.js tests
├── package.json              # Test and deployment-check scripts
├── .github/workflows/        # Automated tests
├── .gitignore                # Excludes local secrets (.dev.vars / .wrangler)
└── README.md                 # Setup and operations guide
```

---

## Google Sheet columns (`ig_rules_template.csv`)

| Column | Name | Purpose | Example |
| :--- | :--- | :--- | :--- |
| **A** | `keywords` | Keywords separated by English or Arabic commas; Arabic text normalization is supported. | `"youtube, yt"` |
| **B** | `dm_message` | Message text and optional link. For a suitable button card, the first line is the title, the second is the description, and the link becomes a button. | `"Your guide is ready\nhttps://example.com"` |
| **C** | `active` | Enable or disable the rule (`YES` / `NO`). A value is required; an unknown value causes the Sheet to be rejected. | `YES` |
| **D** | `media_id` | Optional Reel filter. Leave blank to apply the rule to scanned Reels. | *(blank)* |
| **E** | `dm_variants` | Optional additional message alternatives separated by `|||`. One is selected randomly from these and `dm_message`. | `Hello!|||Welcome!` |

---

## Quick setup

### 1. Set up the official Meta app

1. Create an app at [Meta for Developers](https://developers.facebook.com/apps/).
2. Choose the **`Manage messaging & content on Instagram`** use case, then open **`API setup with Unified login`** and connect a Business Portfolio as required.
3. Create a valid access token for your login method and account. Check its expiration and current permission requirements in Meta's documentation. Instagram Login may require:
   - `instagram_business_basic`
   - `instagram_business_manage_comments`
   - `instagram_business_manage_messages`
4. Record your account's `IG_USER_ID` and `OWN_USERNAME`.

### 2. Create and publish the Google Sheet as CSV

1. Create a Google Sheet and import `ig_rules_template.csv`, or add the four columns `keywords`, `dm_message`, `active`, and `media_id`, followed optionally by `dm_variants`.
2. Select **File → Share → Publish to web**.
3. Select the rules sheet, choose **Comma-separated values (.csv)**, and copy the resulting URL as `SHEET_CSV_URL`.

### 3. Create Workers KV and deploy to Cloudflare

Use Wrangler with the Durable Object configuration in this repository. Development requires Node.js 22.12 or newer and a Cloudflare account. Install the locked dependencies first:

```bash
npm ci
npx wrangler login
# 1. Create a KV namespace.
npx wrangler kv namespace create STATE_KV

# For remote previews, create a separate preview namespace.
# Local development uses local storage.
npx wrangler kv namespace create STATE_KV --preview

# 2. Put the returned id and preview_id in wrangler.jsonc, update vars,
#    and add the secrets interactively.
npx wrangler secret put IG_ACCESS_TOKEN
npx wrangler secret put ADMIN_SECRET

# 3. Test and deploy. Cron is disabled in the supplied configuration.
npm test
npm run check:deploy
npx wrangler deploy
```

> **Important:** `crons: []` disables scheduled runs. After checking `/status` and testing with `dry=1` below, change `crons` to `["*/5 * * * *"]` in `wrangler.jsonc` and run `npx wrangler deploy` again. This starts real sending every five minutes, so review your rules first. When upgrading an existing installation, stop the old Cron, wait for its runs to finish and the Cloudflare change to propagate, and do not run two versions at the same time.

> Deploy using Wrangler and this configuration file: the `durable_objects` and `migrations` settings create the coordinating storage. Copying `worker.js` alone into the dashboard is insufficient. `STATE_KV` is used only to import legacy state, but the binding must remain present even for a new installation.

#### Upgrading an existing installation

1. Stop Cron and any manual runs of the old version, then wait for the last KV write to propagate. Back up the `state` key in the existing KV namespace. KV is not immediately consistent across all regions, so the latest write may take time to appear.
2. Ensure that `STATE_KV` in `wrangler.jsonc` points to the old KV namespace, then deploy using Wrangler. On the first `/status`, `/run`, or Cron request, the new version imports KV state into the Durable Object **once**; check `/status` after deployment. The Durable Object then becomes authoritative, and updates are no longer written to KV.
3. After verification, explicitly enable Cron as described above. Do not run the old and new versions together or roll back without a plan to restore the new state, as either can cause duplicate messages. The new version atomically migrates Reel users into Durable Object chunks; keep a backup before upgrading.
4. The defaults are API `v26.0` and login type `instagram`. If using Facebook Login, set `META_LOGIN` to `facebook`. Test the version and permissions with your real Meta account before enabling automation; local tests do not establish account compatibility.
5. **Breaking change:** Update older clients that use `?secret=` or `GET /run`. They must now use `Authorization: Bearer <ADMIN_SECRET>` and `POST /run`. Old URLs no longer work. Rotate any secret previously placed in a URL because it may remain in browser history or server logs.

**Important limits:** The system records send intent before contacting Meta and records success before the public reply. If the outcome is ambiguous, it is not automatically retried: it is recorded in `uncertain` on the next live run, and the message may not have been sent. Review it as described below. Authorization errors halt sending until `/resume`; other comment-specific failures back off and stop after three attempts. The system retains the latest 3,000 processed comment IDs and removes Reel users seven days after the Reel was last scanned, so deduplication is not permanent. Unmatched comments remain eligible if rules change. A concurrent request returns `409`.

### Development tests

Node.js 22.12 or newer and the locked dependencies are required:

```bash
npm ci
npm test
npm run check:deploy
```

The tests mock Meta and run local workerd with Durable Object and KV; they do not send real messages. Use `npm run check:deploy` to check deployment configuration, then test your own account with `dry=1`.

### 4. Check and safely test before launch

Admin endpoints no longer accept the secret in the URL. Enter it without echo in a trusted shell session rather than putting it in a file or command history, and replace the domain:

```bash
read -r -s -p 'ADMIN_SECRET: ' ADMIN_SECRET; echo
BASE='https://YOUR-WORKER.workers.dev'
# Storage and rules status; the token is not checked by default.
curl -fsS -H "Authorization: Bearer $ADMIN_SECRET" "$BASE/status"
# Optional live token/account-ID check against Meta; not a full permission check.
curl -fsS -H "Authorization: Bearer $ADMIN_SECRET" "$BASE/status?check=1"
# Simulate without sending.
curl -fsS -X POST -H "Authorization: Bearer $ADMIN_SECRET" "$BASE/run?dry=1"
# Real send with a maximum of one message — use only when ready.
curl -fsS -X POST -H "Authorization: Bearer $ADMIN_SECRET" "$BASE/run?max=1"
unset ADMIN_SECRET
```

Command arguments may be visible to other local processes; use a trusted device and follow your secret-management policy. Run the simulation first and review your rules before requesting a live send. `GET /run` returns `405`; requests without valid authentication return `401`; `?secret=` is not accepted.

### Review uncertain messages

`pendingDm` means a send outcome is unresolved. On the next live run it moves to `uncertain` and is not retried automatically. Check `/status`, then verify **in Meta** whether the message arrived before permitting a retry. Status includes the comment, Reel, and user identifiers; treat them as private data.

```bash
# After entering ADMIN_SECRET and BASE as above:
# Acknowledge the review without resending.
curl -fsS -X POST -H "Authorization: Bearer $ADMIN_SECRET" -H 'Content-Type: application/json' \
  --data '{"commentId":"COMMENT_ID","action":"acknowledge"}' "$BASE/review"
# Only after verifying that the message was not sent: allow a later retry.
# Retrying a delivered message can cause a duplicate.
curl -fsS -X POST -H "Authorization: Bearer $ADMIN_SECRET" -H 'Content-Type: application/json' \
  --data '{"commentId":"COMMENT_ID","action":"retry"}' "$BASE/review"
# After fixing the cause of a specific rejected comment:
curl -fsS -X POST -H "Authorization: Bearer $ADMIN_SECRET" -H 'Content-Type: application/json' \
  --data '{"commentId":"COMMENT_ID","action":"reset_rejection"}' "$BASE/review"
# After fixing account permissions or token problems:
curl -fsS -X POST -H "Authorization: Bearer $ADMIN_SECRET" "$BASE/resume"
```

Re-enter the secret if you ran `unset ADMIN_SECRET` above, and remove it again when finished. New live runs stop when 1,000 uncertain outcomes or 3,000 rejected comments accumulate until they are reviewed. `/resume` does not automatically reactivate rejected comments or uncertain outcomes.

### Configuration and limits

You can adjust the `vars` in `wrangler.jsonc` within the following ranges; defaults are shown in parentheses:

| Variable | Range | Purpose |
| --- | --- | --- |
| `MAX_REELS_TO_SCAN` | 1–10 (3) | Reels scanned per run from the current page |
| `MAX_SENDS_PER_RUN` | 1–5 (5) | Maximum sends per run |
| `MAX_DMS_PER_HOUR` | 1–60 (60) | Local hourly send limit |
| `MAX_COMMENT_PAGES_PER_REEL` | 1–4 (4) | Comment pages scanned per Reel |
| `RATE_LIMIT_COOLDOWN_SEC` | 60–86400 (900) | Cooldown duration in seconds |
| `META_API_VERSION` | A version such as `v26.0` | Meta API version; test with your account before enabling |
| `META_LOGIN` | `instagram` or `facebook` | Login type used to determine the Graph API host |

Keywords match complete words or phrases using Unicode boundaries after Arabic normalization; for example, `yt` does not match `city`. Comments with missing, invalid, or future timestamps do not receive messages. The system rotates through media and comment pages using saved cursors, so reaching older posts on large accounts may take time. Changes to Meta's pages during scanning may affect coverage; complete coverage is not guaranteed. Only `media_product_type=REELS` is selected.

The system uses usernames and Meta IDs when available to reduce duplicates, but cannot reliably link a username change if Meta does not return a stable ID. It skips comments without a user identity or with additional pages of owner replies rather than risk a duplicate; these may require manual review. Local limits do not guarantee compliance with Meta's changing quotas.

### Troubleshooting and monitoring

- `/status` shows `lastRun`, `lastFailure` (retained after a later success or pause), Sheet and configuration status, cooldown, `uncertain`, `rejected`, `halted`, and `tokenCheck`. Diagnostics remain available if the Sheet fails. `not_checked` means the token was **not** checked; `check=1` performs only a basic identity read and does not guarantee messaging permissions. If the check is `failed`, inspect the error code, token validity, account ID, and permissions.
- `Invalid CSV headers`: Publish the correct sheet as CSV with the first four columns in the template's order. `No active rules`: enable a rule with keywords and a message.
- `409`: Another sweep or status request is running; wait and retry. If `paused`, wait for the cooldown or hourly limit to expire. No results may mean the Reel is not on the first page of 25 posts, the safety window has expired, or no complete keyword matched.
- If `halted` appears, fix the token or permissions first, then use authenticated `POST /resume`. Repeated comment-specific errors appear in `rejected` and can be reset through `/review` after fixing the cause.
- In Meta Development Mode, testing may be limited to people with appropriate roles. Check Meta's current requirements for app review, Live mode, and permissions before using the app with the public.
- Monitor Cloudflare logs with `npx wrangler tail` and review retention and costs. Cron logs a summary without comment text or usernames. `lastRun` is not a substitute for alerting or a delivery guarantee. Network and Meta errors differ from configuration errors; live testing may be needed after checking permissions.
- For local testing, use `npx wrangler dev --local`: Cron does not run automatically, and KV and Durable Object storage are local. Token and Sheet checks require appropriate network access and secrets. Do not copy production secrets into an untrusted environment.

---

## Security warning

**Never commit** the access token (`IG_ACCESS_TOKEN`), admin secret (`ADMIN_SECRET`), or other secrets to a public GitHub repository. Use Cloudflare Secrets.

## License

Open source under the **MIT License**. You may modify and use it for your accounts and projects.

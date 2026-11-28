# Architecture

## Overview

```
Telegram ── HTTPS webhook ──▶ Cloudflare Worker
                                  │
                    ┌─────────────┼─────────────┐
                    ▼             ▼             ▼
              KV (FILES)   Deleter DO    RateLimiter DO
                    │             │             │
                    └──────▶ Backup worker (/sync)
```

One file, `src/index.js`, contains the whole system: the webhook
handler, the Telegram client, the admin commands, and both Durable
Object classes. There is deliberately no separate server, queue, or
database process to operate.

## Components

### Worker (`src/index.js`)

- Verifies every webhook call with Telegram's `secret_token`.
- Processes each update **synchronously** and then answers `200`.
  Background `waitUntil` work was tried and reverted: the runtime
  silently dropped it, so file adds and user records stopped landing.
- Never returns `500`. Unexpected errors are caught, logged to KV
  (`errlog:<timestamp>`, 7-day TTL), and answered `200`, so Telegram
  does not retry the same update in a loop.

### KV (`FILES`)

| Key | Value |
|---|---|
| `file:<code>` | `{ files: [{file_id, file_name, size}], title, uploaded_at, updated_at }` |
| `user:<id>` | `{ id, first_name, username, last_seen }` — written at most once per hour per user |
| `banned:<id>` | `{ id, reason, banned_by, banned_at }` |
| `muted:<id>` | `{ until }` or `{ until: 0, permanent: true }` |
| `mutehist:<id>` | `[timestamps]` of recent mutes |
| `errlog:<ts>` | failed update, kept 7 days |
| `broadcast:lock` | guard against overlapping broadcasts (3-min TTL) |

Reads are cheap; writes are the scarce resource on the free tier
(1,000/day). That is why user records are read first and written
only when missing or stale, and why there is no polling anywhere.

### Deleter (Durable Object)

One instance per delivered message (`<chatId>:<messageId>`). On
creation it stores the job and sets an alarm for `now + 61,000 ms`.
When the alarm fires it deletes that one message, then — only for the
last file of a delivery — sends the redownload button once. Nothing
runs when the bot is idle.

### RateLimiter (Durable Object)

One instance per user id. Requests for one user are handled
sequentially inside that instance, so counting is exact. This
matters: KV read-modify-write was measured losing increments under
fast requests (27 sequential requests left the counter at 7). KV only
mirrors mute state so `/muted` and `/unmute` can list it.

Rules: >120 requests in a sliding 4-minute window → 2-minute mute.
Two mutes inside 10 minutes → permanent mute + a notification to all
admins. Admins are exempt.

### Backup sync (`/sync`)

Every `/add`, `/del`, `/ban` and `/unban` is POSTed to
`BACKUP_WORKER_URL` with the shared `WEBHOOK_SECRET`. The standby
worker applies the same write to its own KV. If the live account hits
its quota, the webhook can be re-pointed at the standby worker and
every deep link keeps working.

## Security model

- Secrets (`BOT_TOKEN`, `WEBHOOK_SECRET`) live in Cloudflare
  Secrets only.
- The `/setup` and `/sync` endpoints require the webhook secret.
- Admin identity is a server-side allow-list (`ADMIN_IDS`); admin
  commands are invisible to non-admins.
- The bot works in private chats only and leaves groups on sight.
- No user-facing message names the owner or the admins.

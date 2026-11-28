# Telegram File Uploader Bot 🚀

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare)](https://workers.cloudflare.com/)
[![Telegram Bot API](https://img.shields.io/badge/Telegram-Bot%20API-26A5E4?logo=telegram)](https://core.telegram.org/bots/api)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Durable Objects](https://img.shields.io/badge/Durable%20Objects-SQLite-blue)](https://developers.cloudflare.com/durable-objects/)

> A production-grade Telegram file-delivery platform running entirely on the edge — no servers, no databases to manage, no idle polling.

**Read this in other languages:** [فارسی](docs/README.fa.md) · [Español](docs/README.es.md) · [العربية](docs/README.ar.md)

---

## ✨ What it does

A complete file-distribution system for Telegram channels. Admins upload files once; users receive them through deep links, with access control, automatic expiry, and abuse protection built in.

| Feature | How it works |
|---|---|
| **Forced channel membership** | Users must join every configured channel before any file is delivered. Join state is verified live via `getChatMember`. |
| **Deep-link delivery** | Each file gets a link like `t.me/<bot>?start=<code>` — share it in a channel, users tap and receive the file. |
| **File bundles** | Several files can share one code and are delivered together. |
| **Newest files** | One menu button lists the 8 newest files with Jalali (Persian calendar) upload dates. |
| **Auto-delete in 61 seconds** | Every delivered message gets its own Durable Object alarm — exactly 61 s after sending, the message is deleted and a redownload button is offered. No cron, no idle work. |
| **Exact rate limiting** | More than 120 requests in a sliding 4-minute window → 2-minute mute. Two mutes in 10 minutes → permanent mute + admin alert. Counting runs in a per-user Durable Object, because KV read-modify-write loses increments under load. |
| **Admin moderation** | `/ban`, `/unban`, `/banned`, `/muted`, `/unmute`, `/users`, `/list`, `/del` — all admin-only and invisible to other users. |
| **Broadcast** | Reply to any message with `/broadcast` and it is copied to every bot user, with a sent/failed summary and a lock against overlapping broadcasts. |
| **Multi-account failover** | Every add/delete/ban is synced to a standby worker, so the webhook can move to another Cloudflare account without losing files. |
| **Privacy by design** | Private chats only — the bot leaves groups immediately. No user-facing message names the owner or admins. |

## 🏗️ Architecture

```
Telegram ──webhook──▶ Cloudflare Worker (src/index.js)
                          │
                          ├─▶ KV (FILES)          files, users, bans, mutes
                          ├─▶ Deleter DO          one alarm per delivered message (61 s)
                          ├─▶ RateLimiter DO      exact per-user request counting
                          └─▶ Backup worker       /sync replication (failover)
```

Full design notes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

### Why this design?

- **Serverless edge** — global low latency, zero server maintenance, generous free tier.
- **Durable Objects, not timers** — deletion and rate limiting are exact, per-message and per-user, with no background jobs burning quota.
- **KV writes are throttled** — user records are written at most once per hour, so the free tier's daily write quota is never wasted on reads.
- **Synchronous webhook processing** — updates are awaited before answering `200`, because background `waitUntil` tasks were silently dropped in this runtime. Errors are logged to KV and the webhook never returns `500`.

## ⚡ Quick start

```bash
# 1. Create a bot with @BotFather and get its token
# 2. Create a KV namespace
npx wrangler kv namespace create FILES

# 3. Put the KV id, channels and admin ids in wrangler.toml
# 4. Set the secrets (never commit them)
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET

# 5. Deploy (first deploy registers the Durable Object classes)
npx wrangler deploy

# 6. Register the webhook
curl "https://<your-worker>.workers.dev/setup?secret=<WEBHOOK_SECRET>"
```

## 🤖 Commands

| Command | Who | What it does |
|---|---|---|
| `/start <code>` | Everyone | Open a file from a channel link |
| `/newest` | Everyone | 8 newest files |
| `/id` | Everyone | Your Telegram id |
| `/help` | Everyone | Help (admins see the full guide) |
| `/add <code> [title]` | Admin | Reply to a file/video/GIF to store it |
| `/list`, `/del <code>` | Admin | List / delete stored files |
| `/users` | Admin | All bot users (chunked, never truncated) |
| `/broadcast` | Admin | Reply to a message to send it to all users |
| `/ban`, `/unban`, `/banned` | Admin | Ban management |
| `/unmute`, `/muted` | Admin | Mute management |

## 🔐 Security

- Bot token and webhook secret live only in Cloudflare Secrets — never in code or git.
- Webhook requests are verified with Telegram's `secret_token`.
- Admin commands are checked against `ADMIN_IDS`; admins are exempt from rate limiting and cannot be banned.
- Forward auto-add is off by design — files are added manually with `/add` only.

## 🤝 Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Pull requests are welcome — please keep secrets out of code and tests.

## 📄 License

MIT — see [LICENSE](LICENSE).

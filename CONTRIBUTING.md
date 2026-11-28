# Contributing

## Ground rules

- **Never commit secrets.** No bot tokens, webhook secrets, admin
  ids, channel names, or account ids. Use `.env.example` as the
  template and keep real values in `.dev.vars` / Cloudflare Secrets.
- Keep the bot working in private chats only.
- Keep user-facing text free of owner/admin identities.

## Workflow

1. Fork the repo and create a branch.
2. Test with `npx wrangler dev` against a test bot before deploying.
3. Keep changes small and focused; one feature per pull request.
4. Update the README (English + Persian) when you change behaviour.

## Reporting issues

Include the command, the expected result, and the `errlog:*` entry
from KV if one exists. Do not include tokens, user ids, or file ids
from a live bot.

# Dual-platform assistant

The active application is the Node.js service in `src/`. It runs one shared command core behind a Baileys WhatsApp adapter and a grammY Telegram long-polling adapter. The original Python Telegram app and earlier standalone WhatsApp companion remain in the repository as legacy code; `npm start` runs the new service.

## Requirements and startup

Use Node.js 20 or newer and a PostgreSQL database. Copy `.env.example` to `.env`, set `DATABASE_URL`, `AI_KEYS`, and the platform credentials you plan to use, then run:

```sh
npm ci
npm start
```

Migrations run on boot. `/health` reports database and adapter status. Keep credentials only in environment variables. Do not commit `.env` or a Telegram MTProto session. Render provides `RENDER_EXTERNAL_URL`; the active Telegram adapter uses it to register an authenticated webhook, while local runs without that value use long polling.

### WhatsApp pairing and deploys

Set a stable `WA_SESSION_ID` and start the service. By default, scan the QR in WhatsApp → Linked devices → Link a device. If you are viewing deployment logs on the same phone, set optional `WA_PAIRING_NUMBER` to your WhatsApp number with country code, digits only and no `+`, spaces, or punctuation. The service prints a one-time pairing code in its logs; on the phone, open WhatsApp → Linked devices → Link a device → Link with phone number instead, then enter the code. Treat the code as private while it is valid. The Baileys credentials and signal keys are stored in PostgreSQL under that session ID. Keep the same database and `WA_SESSION_ID` across deployments to reuse the session. If WhatsApp reports a logged-out session, the service stops reconnecting and logs the condition; a new pairing is then required.

WhatsApp direct chat replies are paused by default. Ordinary incoming text is not sent to the AI handler, and command replies are suppressed. Set `WA_CHAT_REPLIES_ENABLED=true` to restore WhatsApp chat replies. Telegram replies and WhatsApp status automation are unaffected.

To run additional WhatsApp numbers, run separate service instances with distinct `WA_SESSION_ID` values and the same database. Baileys is an unofficial WhatsApp Web integration. It can violate WhatsApp terms or lead to account restrictions. Use only with consenting contacts; the app caps automated actions at 40 per tenant per hour and does not support increasing that cap through commands.

### Telegram

Set `TG_BOT_TOKEN` to enable the grammY Bot API adapter. On Render, inbound Telegram updates use `/telegram/webhook`, which can wake a sleeping Free web service; elsewhere, the adapter uses long polling. Telegram and WhatsApp share the same commands and PostgreSQL-backed tenant settings.

Telegram's Bot API does not provide real story reactions. The optional `src/tg/userbot.js` uses MTProto for those reactions. Channel story posting also uses MTProto: the logged-in account must be an administrator with `post_stories` rights, and Telegram must report an available story slot. Channel boosts determine story availability. The Bot API's `postStory` method targets managed business accounts, not a channel. See [Telegram's story API](https://core.telegram.org/api/stories), [channel boost rules](https://core.telegram.org/api/boost), and [Bot API `postStory`](https://core.telegram.org/bots/api#poststory).

Set `TG_USERBOT=1`, `TG_API_ID`, `TG_API_HASH`, `TG_USERBOT_SESSION`, and `TG_STORY_CHANNEL` to enable the optional account. Obtain API credentials from Telegram's developer portal and generate the session securely. Keep the session string private. Userbot connection errors are isolated and do not stop the bot-token adapter.

The userbot exposes `postStory({ mediaPath, caption })` from `src/tg/story.js` and `reactToStory(peerId, storyId, emoji)` from `src/tg/userbot.js`. The bot-token API cannot react to stories without MTProto.

## Access and first use

Set `OWNER_JIDS` to a comma-separated list of owner WhatsApp JIDs and Telegram numeric user IDs. Set `OWNER_CONTACT_URL` to the owner's public contact link. Unknown chats receive invite-only instructions until they are authorized. Owners can issue a one-use code with `/issue`; new users send `/code CODE` and complete a three-step setup. New tenants stay in status dry-run for 24 hours.

The public `/` page explains the service and has a request-access form. A new request is sent to configured owners with an approve button. Approval creates a one-use invite code. Requests are rate-limited; configure at least one owner ID so requests have a destination.

## Commands

- `/help` and `/start` show help; `/id` shows the current platform ID.
- `/name <name>` changes the assistant's name. `/persona <text>` changes its voice. Replies use first person when referring to the assistant and do not volunteer model details. If asked directly whether it is AI, it answers truthfully.
- `/status on|off` enables or disables status automation. `/emoji <emoji>` sets the reaction. `/comment on|off`, `/mutuals on|off`, and `/dry-run on|off` control status behavior. Status actions are disabled by default, respect the saved-contact check, and run in dry-run during onboarding.
- `/hours <range>`, `/quiet <range>`, and `/mute on|off` save tenant preferences. `/timezone Area/City` sets reminder time zone.
- `/remind <when and what>` creates a draft. Confirm with the button or `/confirm TOKEN` before it is inserted. `/reminders` lists pending items; `/cancel ID` cancels one.
- `/clear` clears persistent conversation history. `/model <name>` changes the per-tenant model setting; `/model` without a name does not disclose it.
- Owner-only commands are `/issue`, `/revoke CODE`, `/stats`, `/approve REQUEST_ID`, and `/broadcast <text>`.

## Limits and operational notes

Render Free services can sleep after idle time. Telegram webhooks can wake the service when an update arrives, but a Baileys WhatsApp socket cannot receive messages while its process is asleep. Reliable, continuous WhatsApp replies require an always-on host; code changes cannot remove this platform limit.

The shared persisted token bucket starts with a 40-action burst and refills at 40 tokens per hour per tenant. Status views, reactions, comments, and message sends consume quota. No command raises this cap. Avoid bulk or unsolicited actions.

The reminder worker checks every 30 seconds and claims up to 20 due reminders per tick with `FOR UPDATE SKIP LOCKED`. Reminder sends use the same persisted rate limiter. Claims still in `sending` for more than 15 minutes are marked failed for review. A crash after a platform accepts a send but before the database records it can still leave delivery uncertain; chat platforms do not provide exactly-once delivery transactions.

The reminder parser needs a working OpenAI-compatible endpoint and `AI_KEYS`. A user must confirm the proposed local time before a reminder is saved. Recurrence is not enabled. WhatsApp contacts are learned from Baileys contact updates; the mutual-only status check requires a contact to be present in that saved-contact list.

The legacy `app.py` still requires `BOT_TOKEN` and supports `/start`, `/help`, `/id`, `/clear`, and `/model`. It is not started by the active `npm start` command. The `whatsapp/` subdirectory also contains the earlier file-auth implementation; use the root app for the PostgreSQL-backed service.

# WhatsApp AI companion (Baileys)

This is an additional WhatsApp connector for the existing Python/Flask Telegram bot. It does not replace or modify the Telegram runtime. It uses the same OpenAI-compatible AI API format and accepts one or more API keys.

## Run locally in Termux

```sh
pkg update -y
pkg install nodejs-lts git -y
cd ~/bot/whatsapp
npm install
cp .env.example .env
nano .env
npm start
```

Add your AI key(s) to `.env`. The bot prints a QR code. In WhatsApp, open **Linked devices → Link a device** and scan it. The paired session is stored in `auth_info/`; keep that folder private and backed up securely. Do not share it or commit it.

## Behaviour

- Replies to incoming direct-chat text messages and text captions with AI.
- Maintains short in-memory conversation history per chat.
- Supports comma-separated API keys with fallback when a provider fails.
- Uses a configurable conversational personality.
- Can send a heart reaction to received WhatsApp Status updates when `AUTO_LIKE_STATUS=true`.
- Group replies are disabled by default. Set `RESPOND_IN_GROUPS=true` to enable them; this can create noisy group conversations.

Status reactions depend on WhatsApp/Baileys protocol support and may stop working after WhatsApp changes its protocol. A heart reaction is not a guarantee of the exact native Status Like interaction on every WhatsApp version.

## Configuration

Edit `.env` to customise the bot's identity at any time, then restart it:

- `BOT_NAME`: any name you choose, such as Alex, Brian, Sarah, or Emma.
- `BOT_GENDER`: `male`, `female`, `neutral`, or `nonbinary`. This tells the AI how to describe the bot if asked.
- `BOT_PRONOUNS`: optional explicit pronouns such as `he/him`, `she/her`, or `they/them`. Leave it blank to derive pronouns from `BOT_GENDER`.
- `BOT_PERSONALITY`: free-form instructions for the bot's conversational character.

For example, set `BOT_NAME=Sarah`, `BOT_GENDER=female`, and leave `BOT_PRONOUNS=` blank for she/her. Set `BOT_NAME=Alex`, `BOT_GENDER=male` for he/him, or use `neutral` for they/them. Save the file and restart with `npm start` for changes to take effect. See `.env.example` for all settings. Keep `.env` and `auth_info/` out of Git. The bot needs to stay running and connected to the internet to reply. Termux may need battery-optimization exemption and a wake lock for longer sessions.

## Important

Baileys is an unofficial WhatsApp Web client, not a Meta-approved API. Use at your own risk; WhatsApp may limit or ban accounts for unofficial automation. Do not use it for unsolicited bulk messages. This connector is intended for personal, consent-based conversations.

# AI Telegram + WhatsApp Bot

The original Python/Flask Telegram bot remains in the repository root. A separate Node.js WhatsApp companion has been added under `whatsapp/`; it uses Baileys and the same OpenAI-compatible AI API configuration style.

## Telegram (existing)

Telegram bot that chats through an OpenAI-compatible API. Webhook mode, built for Render.

Env vars: `BOT_TOKEN`, `AI_KEYS` (comma-separated), `AI_BASE_URL`, `AI_MODEL`,
`ALLOWED_USERS` (optional, comma-separated Telegram IDs), `SYSTEM_PROMPT` (optional).

Render: New > Web Service > connect this repo.
Build: `pip install -r requirements.txt`
Start: `gunicorn app:app --workers 1 --threads 8 --timeout 120 --bind 0.0.0.0:$PORT`

## WhatsApp (new, Baileys)

See [whatsapp/README.md](whatsapp/README.md) for setup. It runs separately from the Telegram webhook service:

```sh
cd whatsapp
npm install
cp .env.example .env
# Add your AI_KEYS to .env
npm start
```

Scan the QR code using WhatsApp > Linked devices > Link a device. The WhatsApp process must stay running to receive and answer messages. Keep `whatsapp/.env` and `whatsapp/auth_info/` private.

Baileys is an unofficial WhatsApp Web integration and may carry account restriction risk. Status heart reactions depend on WhatsApp protocol support. Do not use it for unsolicited bulk messaging.

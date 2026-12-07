# AI Telegram Bot
Telegram bot that chats through an OpenAI-compatible API. Webhook mode, built for Render.

Env vars: BOT_TOKEN, AI_KEYS (comma-separated), AI_BASE_URL, AI_MODEL,
ALLOWED_USERS (optional, comma-separated Telegram IDs), SYSTEM_PROMPT (optional).

Render: New > Web Service > connect this repo.
Build: pip install -r requirements.txt
Start: gunicorn app:app --workers 1 --threads 8 --timeout 120 --bind 0.0.0.0:$PORT

import os, hashlib, threading, logging
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
import requests
from flask import Flask, request, abort

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
log = logging.getLogger("bot")

BOT_TOKEN = os.environ["BOT_TOKEN"]
AI_KEYS = [k.strip() for k in os.environ.get("AI_KEYS", "").split(",") if k.strip()]
AI_BASE = os.environ.get("AI_BASE_URL", "https://aiapiv2.pekpik.com/v1").rstrip("/")
DEFAULT_MODEL = os.environ.get("AI_MODEL", "smart-chat")
SYSTEM = os.environ.get("SYSTEM_PROMPT", "You are a helpful assistant. Be clear and concise.")
ALLOWED = {int(x) for x in os.environ.get("ALLOWED_USERS", "").replace(" ", "").split(",") if x}
MAX_HISTORY = 20
TG = f"https://api.telegram.org/bot{BOT_TOKEN}"
SECRET = hashlib.sha256(BOT_TOKEN.encode()).hexdigest()[:32]

app = Flask(__name__)
pool = ThreadPoolExecutor(max_workers=8)
lock = threading.Lock()
history, models, seen = {}, {}, OrderedDict()
key_idx = 0


def tg(method, **payload):
    try:
        return requests.post(f"{TG}/{method}", json=payload, timeout=30).json()
    except Exception as e:
        log.error("telegram %s failed: %s", method, type(e).__name__)
        return {}


def send(chat_id, text):
    text = text or "(empty reply)"
    for i in range(0, len(text), 4000):
        tg("sendMessage", chat_id=chat_id, text=text[i:i + 4000])


def ask_ai(chat_id, messages):
    global key_idx
    err = "AI_KEYS is empty"
    for n in range(len(AI_KEYS)):
        i = (key_idx + n) % len(AI_KEYS)
        try:
            r = requests.post(
                f"{AI_BASE}/chat/completions",
                headers={"Authorization": "Bearer " + AI_KEYS[i]},
                json={"model": models.get(chat_id, DEFAULT_MODEL), "messages": messages},
                timeout=120,
            )
        except requests.RequestException as e:
            err = type(e).__name__
            continue
        if r.status_code == 200:
            try:
                key_idx = i
                return r.json()["choices"][0]["message"]["content"]
            except (KeyError, IndexError, ValueError):
                err = "bad response: " + r.text[:150]
                break
        err = f"{r.status_code} {r.text[:150]}"
        if r.status_code not in (401, 402, 403, 429):
            break
    raise RuntimeError(err)


HELP = ("Send me any message and I'll reply with AI.\n\n"
        "/clear - reset the conversation\n"
        "/model <name> - switch model\n"
        "/id - show your Telegram ID")


def handle(msg):
    chat_id = msg["chat"]["id"]
    uid = (msg.get("from") or {}).get("id")
    text = (msg.get("text") or "").strip()
    if not text:
        return
    cmd = text.split()[0].split("@")[0].lower() if text.startswith("/") else ""
    if cmd == "/id":
        return send(chat_id, f"Your ID: {uid}")
    if ALLOWED and uid not in ALLOWED:
        return send(chat_id, "Not authorized.")
    if cmd in ("/start", "/help"):
        return send(chat_id, HELP)
    if cmd == "/clear":
        history.pop(chat_id, None)
        return send(chat_id, "Conversation cleared.")
    if cmd == "/model":
        parts = text.split(None, 1)
        if len(parts) < 2:
            return send(chat_id, f"Current model: {models.get(chat_id, DEFAULT_MODEL)}")
        models[chat_id] = parts[1].strip()
        return send(chat_id, f"Model set to {models[chat_id]}")
    if cmd:
        return send(chat_id, HELP)
    with lock:
        h = history.setdefault(chat_id, [])
        h.append({"role": "user", "content": text})
        del h[:-MAX_HISTORY]
        msgs = [{"role": "system", "content": SYSTEM}] + h
    tg("sendChatAction", chat_id=chat_id, action="typing")
    try:
        reply = ask_ai(chat_id, msgs)
    except Exception as e:
        log.error("AI error: %s", e)
        with lock:
            if h and h[-1]["role"] == "user":
                h.pop()
        return send(chat_id, f"AI error: {str(e)[:150]}")
    with lock:
        h.append({"role": "assistant", "content": reply})
        del h[:-MAX_HISTORY]
    send(chat_id, reply)


def safe_handle(msg):
    try:
        handle(msg)
    except Exception:
        log.exception("handler crashed")


@app.get("/")
def index():
    return "ok"


@app.post("/webhook")
def webhook():
    if request.headers.get("X-Telegram-Bot-Api-Secret-Token") != SECRET:
        abort(403)
    u = request.get_json(silent=True) or {}
    with lock: 
        uid = u.get("update_id")
        if uid in seen:
            return "ok"
        seen[uid] = 1
        while len(seen) > 500:
            seen.popitem(last=False)
    if u.get("message"):
        pool.submit(safe_handle, u["message"])
    return "ok"


def setup():
    base = os.environ.get("PUBLIC_URL") or os.environ.get("RENDER_EXTERNAL_URL")
    if not base:
        log.warning("No PUBLIC_URL / RENDER_EXTERNAL_URL: webhook not set")
        return
    log.info("setWebhook: %s", tg("setWebhook", url=base.rstrip("/") + "/webhook",
             secret_token=SECRET, allowed_updates=["message"]))
    tg("setMyCommands", commands=[
        {"command": "start", "description": "Start the bot"},
        {"command": "clear", "description": "Reset the conversation"},
        {"command": "model", "description": "Show or switch model"},
        {"command": "id", "description": "Show your Telegram ID"},
    ])


setup()

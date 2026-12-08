# Architecture and audit history

## Active implementation

The active entry point is `npm start` → `src/index.js`. It starts the shared Node.js command core with a Baileys WhatsApp adapter, a grammY Telegram long-poll adapter, an Express access page, and a PostgreSQL-backed reminder worker. The original Python Telegram app and `whatsapp/` standalone app remain in the repository as legacy code; neither is started by the root command.

The active source map is:

| Path | Role |
|---|---|
| `src/index.js` | Startup, migrations, HTTP health/access routes, adapters and worker lifecycle. |
| `src/db.js`, `migrations/` | PostgreSQL pool and serialized, transactional migration runner. |
| `src/store/auth-state.js` | Baileys credentials and signal keys persisted in PostgreSQL by `WA_SESSION_ID`. |
| `src/wa/` | WhatsApp connection lifecycle, messages and status processing. |
| `src/tg/` | Telegram Bot API adapter and optional isolated MTProto story userbot. |
| `src/core/` | Shared commands, AI, tenant/settings, scheduling, reminders and persisted outbound limiter. |
| `src/http/access.js` | Public information page and rate-limited access-request form. |
| `test/` | Node built-in test suite. |

The active environment variables are listed in `.env.example`. Run `npm run check`, `npm test`, and `npm audit --omit=dev --audit-level=high` for local checks. Live database migrations, platform pairing, API responses, and delivery behavior require real service credentials and are not covered by these local checks.

## Phase 0 audit (historical)

The following sections describe only the original checkout at the audited revision below. They are retained as a record of the pre-implementation state, not as a description of the active service.

**Repository audited:** `brianlexyl03-hash/bot`
**Audited revision:** `a9e27e840926e92971ec7daef58cc525ce26bc51` (`origin/main` at clone time)
**Working branch:** `feat/v2` (local)
**Audit scope:** all repository files other than Git metadata. No application code was changed during Phase 0.

## Stack identification

This repository is **(e) a split, mixed stack**: a Python/Flask Telegram webhook bot in the root, plus a separate Node.js WhatsApp connector using **(a) Node + WhiskeySockets/Baileys** under `whatsapp/`. It is not one integrated dual-platform application. The two processes, command handlers, AI histories, and configuration are separate. There is no current Telegram framework such as grammY or Telegraf; Telegram is called directly through the Bot API using `requests`.

## File map

| Path | Role |
|---|---|
| `.gitignore` | Excludes root `.env`, Python bytecode, and `__pycache__`. |
| `README.md` | Describes the root Telegram service and separate WhatsApp companion and their startup instructions. |
| `app.py` | Flask Telegram webhook app; direct Bot API and OpenAI-compatible API calls; in-memory per-chat history/model selection and update deduplication. Calls `setup()` at import time. |
| `render.yaml` | Render Python web service, build/start commands, health path `/`, and two configured environment variables. |
| `requirements.txt` | Python runtime dependencies: Flask, requests, gunicorn. |
| `whatsapp/.env.example` | Example WhatsApp/API/persona and behavior configuration. |
| `whatsapp/.gitignore` | Excludes WhatsApp `.env`, `auth_info/`, `node_modules/`, and logs. |
| `whatsapp/README.md` | WhatsApp setup, behavior, configuration and operational caveats. |
| `whatsapp/index.js` | Baileys WhatsApp socket, file-based session state, QR pairing, message/Status event handling, AI replies and reconnect handling. |
| `whatsapp/package.json` | Node ESM package; `npm start` runs `node index.js`; declares Baileys, dotenv, pino and qrcode-terminal. No package lock is present. |

No migrations directory, PostgreSQL integration, shared core, normalized context, Telegram Node adapter, reminder worker, tenant/access tables, public request-access form, deployment descriptor named `deplexo.yaml`, or tests are present in the audited tree.

## Entry commands and session/pairing

### Telegram

Documented start command (from the repository root):

```sh
gunicorn app:app --workers 1 --threads 8 --timeout 120 --bind 0.0.0.0:$PORT
```

The same command is in `render.yaml`. Flask serves `/` as a plain `ok` response and accepts webhook POSTs at `/webhook`. On module import, `setup()` tries to register the webhook only when `PUBLIC_URL` or `RENDER_EXTERNAL_URL` exists. The Telegram process has no pairing session. Its conversation history, model selection, deduplication set, and API-key rotation index are process memory and are lost on restart. Webhook authentication is derived from `BOT_TOKEN`; it is not stored separately.

### WhatsApp

Documented command (from `whatsapp/`):

```sh
npm start
```

The actual entry is `node index.js`. It initializes Baileys with `useMultiFileAuthState(path.resolve('auth_info'))`; credentials and signal keys are stored as local files in `whatsapp/auth_info/` when run from the documented working directory. Pairing is by QR printed to the terminal and scanned via WhatsApp Linked devices. A `loggedOut` close exits the process; the code tells the operator to remove `auth_info` and pair again. This is disk-backed multi-file auth, not PostgreSQL, and a persistent writable disk/volume is required to retain the session across deployments.

The WhatsApp process maintains history and a seen-message set in memory. Both are lost on restart. There is no HTTP health endpoint or web listener in this process.

## Environment variables currently read

The following are read in code. Optional/default values are shown where present; values in parentheses are not hard-required by code.

### Root Telegram process (`app.py`)

| Variable | Behavior |
|---|---|
| `BOT_TOKEN` | **Required at import** via `os.environ["BOT_TOKEN"]`; absence raises `KeyError` and prevents startup. |
| `AI_KEYS` | Optional comma-separated API keys; empty by default, but AI requests then fail with `AI_KEYS is empty`. |
| `AI_BASE_URL` | Optional; defaults to `https://aiapiv2.pekpik.com/v1`. |
| `AI_MODEL` | Optional; defaults to `smart-chat`. |
| `SYSTEM_PROMPT` | Optional; defaults to `You are a helpful assistant. Be clear and concise.` |
| `ALLOWED_USERS` | Optional comma-separated numeric Telegram user IDs; unset/empty allows all users. `/id` is handled before this check, so unauthorized users can still retrieve their ID. |
| `PUBLIC_URL` | Optional webhook base URL; takes precedence over `RENDER_EXTERNAL_URL`. If neither exists, webhook registration is skipped. |
| `RENDER_EXTERNAL_URL` | Optional fallback webhook base URL. |

`PORT` is referenced by the Render shell start command, not read directly in Python. Render declares `PYTHON_VERSION`, `AI_BASE_URL`, `AI_MODEL`, `BOT_TOKEN`, and `AI_KEYS`; `SYSTEM_PROMPT`, `ALLOWED_USERS`, and webhook base URL are not declared there.

### WhatsApp process (`whatsapp/index.js`)

| Variable | Behavior |
|---|---|
| `AI_KEYS` | Required by explicit startup check; empty/missing exits with code 1. Comma-separated API keys. |
| `AI_BASE_URL` | Optional; defaults to `https://aiapiv2.pekpik.com/v1`. |
| `AI_MODEL` | Optional; defaults to `smart-chat`. |
| `BOT_NAME` | Optional; defaults to `Alex`. |
| `BOT_GENDER` | Optional; code defaults to `neutral` (the example file sets `female`). |
| `BOT_PRONOUNS` | Optional; defaults from gender, or `they/them`. |
| `BOT_PERSONALITY` | Optional; code supplies a default personality. |
| `MAX_HISTORY` | Optional; defaults to `24`, clamped to a minimum of `4`. |
| `RESPOND_IN_GROUPS` | Optional; only exact string `true` enables group responses. |
| `AUTO_LIKE_STATUS` | Optional; enabled unless exact string `false`. |
| `LOG_LEVEL` | Optional; defaults to `warn`. |

`whatsapp/.env.example` documents all of these except `LOG_LEVEL`. `dotenv/config` loads a `.env` from the current working directory; the README's `cd whatsapp` instruction makes its documented location work. There is no unified `.env.example` for the repository root.

## Existing commands and behavior status

### Telegram commands

The Telegram command handler implements:

- `/start` and `/help`: send the static help text.
- `/id`: send the sender's Telegram ID; currently bypasses `ALLOWED_USERS` by design/order of checks.
- `/clear`: clears this chat's in-memory conversation history.
- `/model` and `/model <name>`: show or set this chat's model in memory.
- Any other slash command: returns the help text.
- Ordinary text: calls the configured AI-compatible chat-completions endpoint and replies.

These paths are present in source and listed with Telegram `setMyCommands` (except `/help`, which is handled but not registered with Telegram). They are statically verifiable; a live end-to-end Telegram/AI test was not run because no service credentials or webhook URL were supplied. `/clear` and `/model` state do not survive process restart. The Python source compiles successfully.

### WhatsApp behavior

The code implements QR-based pairing, text/caption extraction for a subset of message types, optional group text replies, AI responses, and a heart reaction attempt for received `status@broadcast` messages. A generic `msg.key.fromMe` filter skips self-authored messages before Status handling. The requested status engine is still absent: there is no tenant filtering, mutuals setting, dry-run, generated comment, timing jitter, persisted quota/rate limiter, or action audit log. The reaction payload does not set `statusJidList`, and the code cannot establish that a native Status Like has landed. WhatsApp history/dedupe are in memory. Reconnect is a fixed 2.5-second retry rather than capped exponential backoff; there is no heartbeat or health endpoint.

There are no reminder, tenancy, invite-code, onboarding, owner-control, customization, Telegram story, or optional Telegram userbot commands/modules in the current code. They are **not implemented**, rather than hidden behind a broken route.

## Dead, broken, and unverified items (with reasons)

| Item | Finding and exact reason |
|---|---|
| Requested unified dual-platform core/adapters | Not implemented: Telegram is Python and WhatsApp is Node, with distinct entry points/handlers and no shared normalized context or core. |
| PostgreSQL-only durable state / migrations | Not implemented: there is no database dependency, `DATABASE_URL` read, schema, or migration runner. Current Telegram and WhatsApp histories/settings are in-memory; WhatsApp authentication is local multi-file storage. |
| WhatsApp durable session across deploys | Not guaranteed: auth is in local `auth_info/`; deployment persistence depends on an attached persistent disk. No Postgres store exists. Logged-out state explicitly exits and requires re-pairing. |
| Reliable Status view/like/comment workflow | Not implemented: only a best-effort generic heart reaction is attempted. No explicit view call, `statusJidList`, status comment generation, tenant settings, quota, jitter, or persisted action tracking. |
| Reminder workflow | Not implemented: no natural-language parser, confirmation UI, reminder storage, worker, timezone handling, or commands. |
| Access gate and tenancy | Not implemented: Telegram has only an optional numeric `ALLOWED_USERS` allowlist; WhatsApp has no gate. No tenants/invite codes/owner commands/onboarding. |
| Customization commands and access-request page | Not implemented: only the Telegram commands listed above exist. Flask `/` returns `ok`; `/request` is absent. WhatsApp has environment-level persona variables, not per-user controls. |
| Telegram stories/reactions via Bot API/userbot | Not implemented: there is no Telegram story module or MTProto userbot. |
| Root clean install/start on documented Render path | Python requirements are declared, but the local environment lacks `gunicorn`; deploy would install it through `requirements.txt`. Runtime startup still requires `BOT_TOKEN`. A real Render deployment was not run. |
| WhatsApp `npm ci` clean install | **Guaranteed to fail on this checkout** because `whatsapp/package-lock.json` (or another npm lockfile) does not exist. `npm ci` requires a lockfile. The README currently says `npm install`, which can resolve dependencies but has no committed reproducible lock. |
| WhatsApp `npm start` in this audit workspace | Not run: `whatsapp/node_modules` is absent and no `AI_KEYS` were supplied. `npm start` after dependency installation would exit immediately if `AI_KEYS` is empty. Node syntax check passes. |
| Telegram webhook live operation | Cannot be verified without a valid `BOT_TOKEN`, a reachable public URL and Telegram access. If both `PUBLIC_URL` and `RENDER_EXTERNAL_URL` are absent, `setup()` explicitly skips webhook registration. |
| Live AI responses | Cannot be verified without valid `AI_KEYS` and an available/compatible configured API endpoint. |
| WhatsApp socket/reconnect correctness | Cannot be verified without a paired session and live WhatsApp network access. Static code uses a fixed 2.5-second retry and a `reconnecting` guard that is reset only upon connection open. |
| Tests | No test files, test script, lint script, or test framework are present in the repository. |

## Checks performed

- Audited every repository file in the checkout, including manifests, deployment config, examples and READMEs.
- `python3 -m py_compile app.py`: passed.
- `node --check whatsapp/index.js`: passed.
- Runtime versions were Python 3.12.3 and Node.js v22.23.4.
- No live external API, deploy, pairing, status reaction, or reminder test was possible or attempted.

## Proposed commit plan (one commit per implementation section)

1. **Section 1 — `feat: persist Baileys auth state in Postgres`**: introduce idempotent migrations and Postgres auth-state store; route WA session through `WA_SESSION_ID`.
2. **Section 2 — `feat: harden WhatsApp connection lifecycle`**: Postgres signal-key cache/store, resilient reconnect, logout handling, heartbeat and health route.
3. **Section 3 — `feat: add tenant-aware WhatsApp status engine`**: status view/reaction/comment handling, settings, dry-run, persisted rate limiter and action logs.
4. **Section 4 — `feat: add durable reminders`**: schema, confirmed reminder creation, timezone-aware worker, list/cancel behavior and safe claiming.
5. **Section 5 — `feat: add tenant onboarding and invite gate`**: tenant/invite persistence, owner actions, gating, onboarding and typed settings.
6. **Section 6 — `feat: add tenant customization and access requests`**: customization commands, public information/request page, owner approval flow and shared-core routing.
7. **Section 7 — `feat: add Telegram adapter and story modules`**: grammY long-poll adapter into the core; story posting and isolated optional MTProto userbot.
8. **Section 8 — `docs: add deployment and operations guidance`**: deployment descriptor, environment documentation, pairing/deploy instructions, safe ramp, known limits and health-monitor guidance.

This plan is sequenced in the requested order. Each implementation section should be a separate commit and should pause for your review before the next section. No implementation commit has been made; approval is requested before Section 1 begins.

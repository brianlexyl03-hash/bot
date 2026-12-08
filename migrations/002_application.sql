CREATE TABLE IF NOT EXISTS tenants (
  id uuid PRIMARY KEY,
  display_name text,
  timezone text NOT NULL DEFAULT 'UTC',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tenant_chats (
  platform text NOT NULL CHECK (platform IN ('whatsapp','telegram')),
  chat_id text NOT NULL,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, chat_id)
);
CREATE INDEX IF NOT EXISTS tenant_chats_tenant_idx ON tenant_chats(tenant_id);
CREATE TABLE IF NOT EXISTS wa_sessions (
  session_id text PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  own_jid text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS wa_contacts (
  session_id text NOT NULL,
  jid text NOT NULL,
  name text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(session_id,jid)
);
CREATE TABLE IF NOT EXISTS invite_codes (
  code_hash text PRIMARY KEY,
  code_hint text NOT NULL,
  issued_by text NOT NULL,
  tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
  expires_at timestamptz,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS settings (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key text NOT NULL,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,key)
);
CREATE TABLE IF NOT EXISTS conversation_messages (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  platform text NOT NULL,
  chat_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('user','assistant')),
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_messages_lookup_idx ON conversation_messages(tenant_id,platform,chat_id,id DESC);
CREATE TABLE IF NOT EXISTS reminder_drafts (
  token text PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  platform text NOT NULL,
  chat_id text NOT NULL,
  body text NOT NULL,
  due_at timestamptz NOT NULL,
  timezone text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS reminders (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  platform text NOT NULL,
  chat_id text NOT NULL,
  body text NOT NULL,
  due_at timestamptz NOT NULL,
  timezone text NOT NULL DEFAULT 'UTC',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','done','cancelled','failed')),
  recurrence text,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS reminders_due_pending_idx ON reminders(due_at) WHERE status='pending';
CREATE TABLE IF NOT EXISTS rate_buckets (
  scope text NOT NULL,
  tokens double precision NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope)
);
CREATE TABLE IF NOT EXISTS action_logs (
  id bigserial PRIMARY KEY,
  tenant_id uuid REFERENCES tenants(id) ON DELETE SET NULL,
  platform text NOT NULL,
  action text NOT NULL,
  target text,
  outcome text NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS action_logs_created_idx ON action_logs(created_at DESC);
CREATE TABLE IF NOT EXISTS status_seen (
  session_id text NOT NULL,
  status_key text NOT NULL,
  poster text NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id,status_key)
);
CREATE TABLE IF NOT EXISTS wa_inbound_events (
  session_id text NOT NULL,
  message_id text NOT NULL,
  chat_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(session_id,chat_id,message_id)
);
CREATE TABLE IF NOT EXISTS access_requests (
  id bigserial PRIMARY KEY,
  contact text NOT NULL,
  platform text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS access_gate_notices (
  platform text NOT NULL,
  chat_id text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(platform,chat_id)
);

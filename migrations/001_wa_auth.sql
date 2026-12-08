CREATE TABLE IF NOT EXISTS wa_auth (
  session_id text NOT NULL,
  id text NOT NULL,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, id)
);
CREATE INDEX IF NOT EXISTS wa_auth_updated_at_idx ON wa_auth(updated_at);

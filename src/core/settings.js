import { pool } from '../db.js';

const schema = {
  persona: { type: 'string', max: 1200, fallback: 'Warm, concise and respectful. Match the user’s tone. Write as the assistant in first person when referring to yourself. Do not volunteer technical implementation details.' },
  name: { type: 'string', max: 80, fallback: 'Assistant' },
  status_enabled: { type: 'boolean', fallback: false },
  status_mutuals_only: { type: 'boolean', fallback: true },
  status_like: { type: 'boolean', fallback: true },
  status_comment: { type: 'boolean', fallback: true },
  status_emoji: { type: 'string', max: 16, fallback: '❤️' },
  status_dry_run: { type: 'boolean', fallback: true },
  status_dry_run_until: { type: 'string', max: 40, fallback: '' },
  timezone: { type: 'string', max: 64, fallback: 'UTC' },
  quiet: { type: 'string', max: 32, fallback: '' },
  hours: { type: 'string', max: 32, fallback: '' },
  mute: { type: 'boolean', fallback: false },
  onboarding_step: { type: 'number', fallback: 0 },
  legacy_model: { type: 'string', max: 100, fallback: process.env.AI_MODEL || 'smart-chat' }
};

function valid(key, value) {
  const def = schema[key];
  if (!def) throw new Error(`Unknown setting: ${key}`);
  if (def.type === 'boolean' && typeof value !== 'boolean') throw new Error(`${key} must be true or false`);
  if (def.type === 'number' && (!Number.isInteger(value) || value < 0 || value > 3)) throw new Error(`${key} must be an integer from 0 to 3`);
  if (def.type === 'string' && (typeof value !== 'string' || value.length > def.max)) throw new Error(`${key} must be text of at most ${def.max} characters`);
  return value;
}

export async function getSetting(tenantId, key) {
  const def = schema[key];
  if (!def) throw new Error(`Unknown setting: ${key}`);
  const { rows } = await pool.query('SELECT value FROM settings WHERE tenant_id=$1 AND key=$2', [tenantId, key]);
  return rows.length ? valid(key, rows[0].value) : def.fallback;
}

export async function setSetting(tenantId, key, value) {
  const data = valid(key, value);
  await pool.query(`INSERT INTO settings(tenant_id,key,value) VALUES($1,$2,$3::jsonb)
    ON CONFLICT(tenant_id,key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`, [tenantId,key,JSON.stringify(data)]);
  return data;
}

export async function getTenant(tenantId) {
  const { rows } = await pool.query('SELECT id,display_name,timezone,created_at FROM tenants WHERE id=$1', [tenantId]);
  return rows[0] || null;
}

export function knownSettings() { return Object.keys(schema); }

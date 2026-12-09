import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { pool } from '../db.js';
import { setSetting } from './settings.js';

const ownerIds = new Set((process.env.OWNER_JIDS || '').split(',').map(x => x.trim()).filter(Boolean));
export const isOwner = id => ownerIds.has(String(id || ''));
const digest = code => createHash('sha256').update(code.trim().toUpperCase()).digest('hex');
function expiryHours(value) {
  if (!Number.isInteger(value) || value < 1 || value > 8760) throw new RangeError('Invite expiry must be an integer from 1 to 8760 hours.');
  return value;
}

export async function findTenant(platform, chatId) {
  const { rows } = await pool.query('SELECT tenant_id FROM tenant_chats WHERE platform=$1 AND chat_id=$2', [platform, String(chatId)]);
  return rows[0]?.tenant_id || null;
}

export async function bindChat({ platform, chatId, userId = null, tenantId }) {
  await pool.query(`INSERT INTO tenant_chats(platform,chat_id,user_id,tenant_id) VALUES($1,$2,$3,$4)
    ON CONFLICT(platform,chat_id) DO UPDATE SET user_id=EXCLUDED.user_id,tenant_id=EXCLUDED.tenant_id`,
  [platform, String(chatId), userId == null ? null : String(userId), tenantId]);
}

export async function ensureTelegramTenant({ chatId, userId = null }, database = pool) {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query("SELECT tenant_id FROM tenant_chats WHERE platform='telegram' AND chat_id=$1", [String(chatId)]);
    if (found.rows[0]) {
      await client.query('COMMIT');
      return found.rows[0].tenant_id;
    }

    const tenantId = randomUUID();
    await client.query('INSERT INTO tenants(id) VALUES($1)', [tenantId]);
    const inserted = await client.query(`INSERT INTO tenant_chats(platform,chat_id,user_id,tenant_id)
      VALUES('telegram',$1,$2,$3) ON CONFLICT(platform,chat_id) DO NOTHING RETURNING tenant_id`,
    [String(chatId), userId == null ? null : String(userId), tenantId]);
    if (inserted.rows[0]) {
      await client.query('COMMIT');
      return inserted.rows[0].tenant_id;
    }

    const raced = await client.query("SELECT tenant_id FROM tenant_chats WHERE platform='telegram' AND chat_id=$1", [String(chatId)]);
    if (!raced.rows[0]) throw new Error('Telegram tenant binding was not created');
    await client.query('DELETE FROM tenants WHERE id=$1', [tenantId]);
    await client.query('COMMIT');
    return raced.rows[0].tenant_id;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function createTenantForSession(sessionId, ownJid) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT tenant_id FROM wa_sessions WHERE session_id=$1 FOR UPDATE', [sessionId]);
    if (found.rowCount) {
      await client.query('UPDATE wa_sessions SET own_jid=$2 WHERE session_id=$1', [sessionId, ownJid || null]);
      await client.query('COMMIT');
      return found.rows[0].tenant_id;
    }
    const id = randomUUID();
    await client.query('INSERT INTO tenants(id,display_name) VALUES($1,$2)', [id, 'Owner']);
    await client.query('INSERT INTO wa_sessions(session_id,tenant_id,own_jid) VALUES($1,$2,$3)', [sessionId,id,ownJid || null]);
    if (ownJid) await client.query(`INSERT INTO tenant_chats(platform,chat_id,user_id,tenant_id) VALUES('whatsapp',$1,$1,$2) ON CONFLICT DO NOTHING`, [ownJid,id]);
    await client.query('COMMIT');
    await setSetting(id,'status_dry_run',true);
    await setSetting(id,'status_dry_run_until',new Date(Date.now()+24*3600_000).toISOString());
    return id;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export async function sessionTenant(sessionId) {
  const { rows } = await pool.query('SELECT tenant_id FROM wa_sessions WHERE session_id=$1', [sessionId]);
  return rows[0]?.tenant_id || null;
}

export async function mintInvite(issuedBy, { expiresHours = 168 } = {}) {
  const hours = expiryHours(expiresHours);
  const code = randomBytes(5).toString('hex').toUpperCase();
  await pool.query("INSERT INTO invite_codes(code_hash,code_hint,issued_by,expires_at) VALUES($1,$2,$3,now() + $4::integer * interval '1 hour')",
    [digest(code), code.slice(-4), String(issuedBy), hours]);
  return code;
}

export async function approveAccessRequest(id, approvedBy, { expiresHours = 168 } = {}) {
  const hours = expiryHours(expiresHours);
  const client = await pool.connect();
  const code = randomBytes(5).toString('hex').toUpperCase();
  try {
    await client.query('BEGIN');
    const request = await client.query("SELECT id FROM access_requests WHERE id=$1 AND status='pending' FOR UPDATE", [id]);
    if (!request.rowCount) { await client.query('ROLLBACK'); return null; }
    await client.query("INSERT INTO invite_codes(code_hash,code_hint,issued_by,expires_at) VALUES($1,$2,$3,now() + $4::integer * interval '1 hour')",
      [digest(code),code.slice(-4),String(approvedBy),hours]);
    await client.query("UPDATE access_requests SET status='approved' WHERE id=$1",[id]);
    await client.query('COMMIT');
    return code;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

export async function consumeInvite(code, { platform, chatId, userId = null }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT code_hash FROM invite_codes WHERE code_hash=$1 AND used_at IS NULL
      AND (expires_at IS NULL OR expires_at>now()) FOR UPDATE`, [digest(code)]);
    if (!rows.length) { await client.query('ROLLBACK'); return null; }
    const tenantId = randomUUID();
    await client.query('INSERT INTO tenants(id) VALUES($1)', [tenantId]);
    await client.query('UPDATE invite_codes SET used_at=now(),tenant_id=$2 WHERE code_hash=$1', [digest(code),tenantId]);
    await client.query('INSERT INTO tenant_chats(platform,chat_id,user_id,tenant_id) VALUES($1,$2,$3,$4)',
      [platform,String(chatId),userId == null ? null : String(userId),tenantId]);
    await client.query('COMMIT');
    await setSetting(tenantId,'status_dry_run',true);
    await setSetting(tenantId,'status_dry_run_until',new Date(Date.now()+24*3600_000).toISOString());
    await setSetting(tenantId,'onboarding_step',1);
    return tenantId;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

export async function revokeInvite(code) {
  const { rowCount } = await pool.query('DELETE FROM invite_codes WHERE code_hash=$1 AND used_at IS NULL', [digest(code)]);
  return rowCount > 0;
}

export async function inviteStats() {
  const { rows } = await pool.query(`SELECT (SELECT count(*) FROM tenants) tenants,
    (SELECT count(*) FROM invite_codes WHERE used_at IS NULL AND (expires_at IS NULL OR expires_at>now())) unused_codes,
    (SELECT count(*) FROM reminders WHERE status='pending') pending_reminders`);
  return rows[0];
}

export async function listReminders(tenantId) {
  const { rows } = await pool.query(`SELECT id,body,due_at,timezone,status FROM reminders
    WHERE tenant_id=$1 AND status IN ('pending','sending') ORDER BY due_at LIMIT 20`, [tenantId]);
  return rows;
}

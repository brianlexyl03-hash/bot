import { pool } from '../db.js';

export async function runOutbound({ tenantId = null, scope, platform, action, target = '', reason, capacity = 40, windowSeconds = 3600 }, send) {
  const client = await pool.connect();
  let allowed = false;
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO rate_buckets(scope,tokens) VALUES($1,$2)
      ON CONFLICT(scope) DO NOTHING`, [scope, capacity]);
    const { rows } = await client.query('SELECT tokens,updated_at FROM rate_buckets WHERE scope=$1 FOR UPDATE', [scope]);
    const row = rows[0];
    const elapsed = Math.max(0, (Date.now() - new Date(row.updated_at).getTime()) / 1000);
    const refilled = Math.min(capacity, Number(row.tokens) + elapsed * capacity / windowSeconds);
    allowed = refilled >= 1;
    const remaining = allowed ? refilled - 1 : refilled;
    await client.query('UPDATE rate_buckets SET tokens=$2,updated_at=now() WHERE scope=$1', [scope, remaining]);
    await client.query(`INSERT INTO action_logs(tenant_id,platform,action,target,outcome,reason)
      VALUES($1,$2,$3,$4,$5,$6)`, [tenantId, platform, action, target, allowed ? 'authorized' : 'skipped', allowed ? reason : 'persisted rate limit exhausted']);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  if (!allowed) return { sent: false, reason: 'rate limit' };
  try {
    const result = await send();
    await pool.query(`INSERT INTO action_logs(tenant_id,platform,action,target,outcome,reason)
      VALUES($1,$2,$3,$4,'sent',$5)`, [tenantId, platform, action, target, reason]);
    return { sent: true, result };
  } catch (error) {
    await pool.query(`INSERT INTO action_logs(tenant_id,platform,action,target,outcome,reason)
      VALUES($1,$2,$3,$4,'failed',$5)`, [tenantId, platform, action, target, `${reason}; ${error.message}`]);
    throw error;
  }
}

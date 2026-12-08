import { randomBytes } from 'node:crypto';
import { DateTime } from 'luxon';
import { pool } from '../db.js';
import { complete } from './ai.js';

export async function parseReminder(text, timezone) {
  const now = DateTime.now().setZone(timezone);
  if (!now.isValid) throw new Error('Timezone is invalid. Set it with /timezone Area/City.');
  const raw = await complete([
    { role: 'system', content: `Convert a reminder request into JSON only: {"body":"short reminder text","iso":"ISO-8601 timestamp with offset","tz":"IANA timezone"}. Current local time is ${now.toISO()} in ${timezone}. Use that timezone unless the user specified another. Resolve relative dates from that local time. If the request has no clear time, choose the next sensible occurrence and preserve the reminder wording in body.` },
    { role: 'user', content: text }
  ], { temperature: 0, maxTokens: 180 });
  const result = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  const due = DateTime.fromISO(result.iso, { setZone: true });
  if (!result.body || !due.isValid || due.toMillis() <= Date.now() || due.toMillis() > Date.now() + 366 * 86400_000) throw new Error('I could not find a valid future time within the next year. Try a clearer date and time.');
  const chosenZone=String(result.tz||timezone);
  try { new Intl.DateTimeFormat('en',{timeZone:chosenZone}).format(); } catch { throw new Error('The parsed timezone was not valid. Set it with /timezone Area/City and retry.'); }
  return { body: String(result.body).slice(0, 500), dueAt: due.toUTC().toISO(), timezone: chosenZone };
}

export async function createDraft({ tenantId, platform, chatId, body, dueAt, timezone }) {
  const token = randomBytes(8).toString('hex');
  await pool.query(`INSERT INTO reminder_drafts(token,tenant_id,platform,chat_id,body,due_at,timezone,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '15 minutes')`, [token,tenantId,platform,String(chatId),body,dueAt,timezone]);
  return token;
}

export async function confirmDraft(token, tenantId, platform, chatId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT * FROM reminder_drafts WHERE token=$1 AND tenant_id=$2
      AND platform=$3 AND chat_id=$4 AND expires_at>now() FOR UPDATE`, [token,tenantId,platform,String(chatId)]);
    if (!rows.length) { await client.query('ROLLBACK'); return null; }
    const d = rows[0];
    const result = await client.query(`INSERT INTO reminders(tenant_id,platform,chat_id,body,due_at,timezone)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING id`, [tenantId,platform,String(chatId),d.body,d.due_at,d.timezone]);
    await client.query('DELETE FROM reminder_drafts WHERE token=$1', [token]);
    await client.query('COMMIT');
    return { id: result.rows[0].id, body: d.body, dueAt: d.due_at, timezone: d.timezone };
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

export async function cancelReminder(tenantId, id) {
  const { rowCount } = await pool.query(`UPDATE reminders SET status='cancelled' WHERE id=$1 AND tenant_id=$2 AND status='pending'`, [id,tenantId]);
  return rowCount > 0;
}

export async function getReminders(tenantId) {
  const { rows } = await pool.query(`SELECT id,body,due_at,timezone,status FROM reminders
    WHERE tenant_id=$1 AND status IN ('pending','sending','failed') ORDER BY due_at LIMIT 20`, [tenantId]);
  return rows;
}

export function startReminderWorker(deliver) {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const client = await pool.connect();
      let jobs;
      try {
        await client.query('BEGIN');
        await client.query(`UPDATE reminders SET status='failed',claimed_at=NULL
          WHERE status='sending' AND claimed_at < now() - interval '15 minutes'`);
        const { rows } = await client.query(`WITH due AS (
          SELECT id FROM reminders WHERE status='pending' AND due_at<=now()
          ORDER BY due_at LIMIT 20 FOR UPDATE SKIP LOCKED
        ) UPDATE reminders r SET status='sending',claimed_at=now() FROM due WHERE r.id=due.id
        RETURNING r.id,r.tenant_id,r.platform,r.chat_id,r.body,r.timezone`);
        jobs = rows;
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
      for (const job of jobs) {
        try {
          await deliver(job);
          await pool.query(`UPDATE reminders SET status='done',sent_at=now() WHERE id=$1 AND status='sending'`, [job.id]);
        } catch (error) {
          console.error('Reminder delivery failed', job.id, error.message);
          const retryable = ['RATE_LIMITED','UNAVAILABLE'].includes(error.code);
          await pool.query(`UPDATE reminders SET status=$2,claimed_at=NULL WHERE id=$1 AND status='sending'`, [job.id,retryable?'pending':'failed']).catch(() => {});
        }
      }
    } catch (error) { console.error('Reminder worker tick failed', error); }
    finally { busy = false; }
  };
  const timer = setInterval(tick, 30_000);
  timer.unref?.();
  tick();
  return () => clearInterval(timer);
}

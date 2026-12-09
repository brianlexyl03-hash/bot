import { pool } from '../db.js';
import { getSetting, setSetting } from '../core/settings.js';
import { runOutbound } from '../core/rate-limit.js';
import { makeStatusComment } from '../core/ai.js';
import { automationAllowed } from '../core/schedule.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const logSkip = (tenantId, sessionId, target, reason) => pool.query(
  `INSERT INTO action_logs(tenant_id,platform,action,target,outcome,reason)
   VALUES($1,'whatsapp','status',$2,'skipped',$3)`, [tenantId, target || sessionId, reason]);

function statusText(msg) {
  const m = msg.message || {};
  return m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || m.documentMessage?.caption || '';
}

export function statusReactionRecipients(sock, poster) {
  const domain = poster?.endsWith('@lid') ? '@lid' : poster?.endsWith('@s.whatsapp.net') ? '@s.whatsapp.net' : null;
  if (!domain) return typeof poster === 'string' && poster.length > 0 ? [poster] : [];
  const candidates = domain === '@lid'
    ? [sock.user?.lid, sock.user?.id]
    : [sock.user?.phoneNumber, sock.user?.id];
  const ownJid = candidates.find(value => typeof value === 'string' && value.endsWith(domain));
  return [...new Set([poster, ownJid].filter(value => typeof value === 'string' && value.length > 0))];
}

export function statusReactionArgs(sock, poster, key, emoji) {
  return [
    { react: { text: emoji, key } },
    { statusJidList: statusReactionRecipients(sock, poster) }
  ];
}

export async function rememberContacts(sessionId, contacts = []) {
  for (const contact of contacts) {
    const jid = contact.id || contact.jid;
    if (!jid) continue;
    await pool.query(`INSERT INTO wa_contacts(session_id,jid,name) VALUES($1,$2,$3)
      ON CONFLICT(session_id,jid) DO UPDATE SET name=COALESCE(EXCLUDED.name,wa_contacts.name),updated_at=now()`,
    [sessionId, jid, contact.notify || contact.name || contact.verifiedName || null]);
  }
}

export async function handleStatus({ sock, msg, tenantId, sessionId }) {
  const key = msg.key;
  const poster = key?.participant || key?.remoteJid;
  const statusId = key?.id;
  if (key?.fromMe) return logSkip(tenantId,sessionId,poster,'self-authored status ignored');
  if (!poster || !statusId) return logSkip(tenantId,sessionId,poster,'status event missing poster or message id');
  const statusKey = `${poster}:${statusId}`;
  const seen = await pool.query('INSERT INTO status_seen(session_id,status_key,poster) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [sessionId,statusKey,poster]);
  if (!seen.rowCount) return logSkip(tenantId,sessionId,poster,'duplicate status event ignored');

  if (!await getSetting(tenantId,'status_enabled')) return logSkip(tenantId,sessionId,poster,'status automation disabled');
  const schedule=await automationAllowed(tenantId,getSetting);
  if (!schedule.allowed) return logSkip(tenantId,sessionId,poster,schedule.reason);
  const mutualsOnly = await getSetting(tenantId,'status_mutuals_only');
  if (mutualsOnly) {
    const contact = await pool.query('SELECT 1 FROM wa_contacts WHERE session_id=$1 AND jid=$2', [sessionId,poster]);
    if (!contact.rowCount) return logSkip(tenantId,sessionId,poster,'poster is not in the saved contact list');
  }
  let dryRun = await getSetting(tenantId,'status_dry_run');
  if (dryRun) {
    const until = await getSetting(tenantId,'status_dry_run_until');
    if (until && Date.parse(until) <= Date.now()) {
      dryRun = false;
      await setSetting(tenantId,'status_dry_run',false);
    }
  }
  if (dryRun) return logSkip(tenantId,sessionId,poster,'dry-run is active; no status action sent');

  await wait(2_000 + Math.floor(Math.random() * 6_001));
  const common = { tenantId, scope: `tenant:${tenantId}`, platform: 'whatsapp', target: poster, reason: 'enabled status automation for saved contact' };
  const viewed = await runOutbound({ ...common, action: 'status_view' }, () => sock.readMessages([key]));
  if (!viewed.sent) return;

  if (await getSetting(tenantId,'status_like')) {
    const emoji = await getSetting(tenantId,'status_emoji');
    const [content, options] = statusReactionArgs(sock, poster, key, emoji);
    await runOutbound({ ...common, action: 'status_like' }, () => sock.sendMessage('status@broadcast', content, options));
  } else await logSkip(tenantId,sessionId,poster,'status_like is disabled');
  if (await getSetting(tenantId,'status_comment')) {
    try {
      const text = statusText(msg);
      const comment = await makeStatusComment(tenantId, poster.split('@')[0], text);
      if (!comment) return logSkip(tenantId,sessionId,poster,'comment generator returned empty text');
      await runOutbound({ ...common, action: 'status_comment', reason: text ? 'generated brief reply to status caption' : 'generated brief reply to status' },
        () => sock.sendMessage(poster, { text: comment }, { quoted: msg }));
    } catch (error) {
      await logSkip(tenantId,sessionId,poster,`comment generation failed: ${error.message}`);
    }
  } else await logSkip(tenantId,sessionId,poster,'status_comment is disabled');
}

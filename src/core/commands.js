import { randomUUID } from 'node:crypto';
import { pool } from '../db.js';
import { getSetting, setSetting } from './settings.js';
import { complete, tenantSystemPrompt } from './ai.js';
import { approveAccessRequest, bindChat, consumeInvite, ensureTelegramTenant, findTenant, inviteStats, isOwner, mintInvite, revokeInvite } from './tenants.js';
import { cancelReminder, confirmDraft, createDraft, getReminders, parseReminder } from './reminders.js';
import { automationAllowed, validateTimeRange } from './schedule.js';

const help = `Hi. Send a message to chat with me.\n\n/name <name> · /persona <text> · /status on|off · /emoji <emoji>\n/comment on|off · /mutuals on|off · /dry-run on|off\n/hours HH:MM-HH:MM · /quiet HH:MM-HH:MM · /mute on|off\n/timezone Area/City · /remind <when and what> · /reminders · /cancel <id>\n/clear · /model <name> · /id`;
const unknownHelp = () => `This assistant is invite-only. Request access from the owner: ${process.env.OWNER_CONTACT_URL || '(owner contact link not configured)'}. Got a code? Send /code YOUR-CODE`;

async function ownerTenantId() {
  const { rows } = await pool.query('SELECT tenant_id FROM wa_sessions ORDER BY created_at LIMIT 1');
  if (rows[0]) return rows[0].tenant_id;
  const id = randomUUID();
  await pool.query('INSERT INTO tenants(id,display_name) VALUES($1,$2) ON CONFLICT DO NOTHING', [id,'Owner']);
  return id;
}

async function gate(ctx) {
  const codeMatch = ctx.text.match(/^\/code\s+(\S+)/i);
  if (codeMatch) {
    const tenantId = await consumeInvite(codeMatch[1], { platform:ctx.platform, chatId:ctx.chatId, userId:ctx.userId });
    return tenantId ? { text:'Invite accepted. Let’s set up your assistant. First, describe its persona and voice in one message.' , tenantId } : { text:'That invite code is invalid, expired, or already used.' };
  }
  await pool.query(`INSERT INTO access_gate_notices(platform,chat_id) VALUES($1,$2)
    ON CONFLICT DO NOTHING RETURNING chat_id`, [ctx.platform,String(ctx.chatId)]);
  return { text: unknownHelp() };
}

async function onboarding(ctx) {
  const step = await getSetting(ctx.tenantId,'onboarding_step');
  if (!step) return null;
  if (step === 1) {
    await setSetting(ctx.tenantId,'persona',ctx.text.slice(0,1200));
    await setSetting(ctx.tenantId,'onboarding_step',2);
    return { text:'Persona saved. Should status automation be on or off? Reply “on” or “off”.' };
  }
  if (step === 2) {
    const value = ctx.text.trim().toLowerCase();
    if (!['on','off'].includes(value)) return { text:'Please reply “on” or “off”.' };
    await setSetting(ctx.tenantId,'status_enabled',value === 'on');
    await setSetting(ctx.tenantId,'onboarding_step',3);
    return { text:'What emoji should I use for status reactions? Send one emoji, or “skip”.' };
  }
  if (step === 3) {
    if (ctx.text.trim().toLowerCase() !== 'skip') await setSetting(ctx.tenantId,'status_emoji',Array.from(ctx.text.trim()).slice(0,2).join(''));
    await setSetting(ctx.tenantId,'onboarding_step',0);
    await setSetting(ctx.tenantId,'status_dry_run',true);
    await setSetting(ctx.tenantId,'status_dry_run_until',new Date(Date.now()+24*3600_000).toISOString());
    return { text:'Setup complete. Status automation will stay in dry-run for 24 hours. Use /status off to disable it or /help to see commands.' };
  }
  return null;
}

async function logHistory(ctx, role, content) {
  await pool.query('INSERT INTO conversation_messages(tenant_id,platform,chat_id,role,content) VALUES($1,$2,$3,$4,$5)',
    [ctx.tenantId,ctx.platform,String(ctx.chatId),role,content]);
  await pool.query(`DELETE FROM conversation_messages WHERE tenant_id=$1 AND platform=$2 AND chat_id=$3
    AND id NOT IN (SELECT id FROM conversation_messages WHERE tenant_id=$1 AND platform=$2 AND chat_id=$3 ORDER BY id DESC LIMIT 20)`,
    [ctx.tenantId,ctx.platform,String(ctx.chatId)]);
}

async function chat(ctx) {
  await logHistory(ctx,'user',ctx.text);
  const { rows } = await pool.query(`SELECT role,content FROM conversation_messages WHERE tenant_id=$1 AND platform=$2 AND chat_id=$3
    ORDER BY id DESC LIMIT 20`, [ctx.tenantId,ctx.platform,String(ctx.chatId)]);
  const [system, model] = await Promise.all([tenantSystemPrompt(ctx.tenantId,ctx.platform),getSetting(ctx.tenantId,'legacy_model')]);
  const answer = await complete([{role:'system',content:system},...rows.reverse()],{model});
  await logHistory(ctx,'assistant',answer);
  return { text:answer };
}

function parseCommand(text) {
  if (!text.startsWith('/')) return null;
  const [first,...args] = text.trim().split(/\s+/);
  return { name:first.split('@')[0].toLowerCase(), arg:args.join(' ') };
}

export async function handleCommand(ctx) {
  if (!ctx || !ctx.platform || ctx.chatId == null || typeof ctx.text !== 'string' || typeof ctx.reply !== 'function') {
    throw new TypeError('Core context must include platform, chatId, tenantId, text and reply()');
  }
  let tenantId = ctx.tenantId || await findTenant(ctx.platform,ctx.chatId);
  if (!tenantId && ctx.chatIdAlt && ctx.chatIdAlt !== ctx.chatId) tenantId = await findTenant(ctx.platform,ctx.chatIdAlt);
  const earlyCommand=parseCommand(ctx.text);
  if (!tenantId && earlyCommand?.name==='/id') return {text:`Your ID: ${ctx.userId ?? ctx.chatId}`};
  if (!tenantId && isOwner(ctx.userId || ctx.chatId)) {
    tenantId = await ownerTenantId();
    await bindChat({platform:ctx.platform,chatId:ctx.chatId,userId:ctx.userId,tenantId});
  }
  if (!tenantId && ctx.platform === 'telegram') {
    tenantId = await ensureTelegramTenant({chatId:ctx.chatId,userId:ctx.userId});
  }
  ctx = {...ctx,tenantId};
  if (!tenantId) return gate(ctx);
  const onboardingReply = await onboarding(ctx);
  if (onboardingReply) return onboardingReply;
  const command = parseCommand(ctx.text);
  if (!command) {
    const schedule = await automationAllowed(tenantId,getSetting);
    if (!schedule.allowed) return {text:''};
    try { return await chat(ctx); }
    catch (error) {
      console.error('Core AI reply failed', {
        name: error?.name || 'Error',
        code: error?.code || 'unknown',
        message: error?.message || 'No error message',
        causeCode: error?.cause?.code || undefined
      });
      return { text:'I could not complete that reply right now. Please try again shortly.' };
    }
  }
  const {name,arg} = command;
  try {
    if (name === '/start' || name === '/help') return { text:help };
    if (name === '/id') return { text:`Your ID: ${ctx.userId ?? ctx.chatId}` };
    if (name === '/clear') {
      await pool.query('DELETE FROM conversation_messages WHERE tenant_id=$1 AND platform=$2 AND chat_id=$3',[tenantId,ctx.platform,String(ctx.chatId)]);
      return { text:'Conversation cleared.' };
    }
    if (name === '/model') {
      if (!arg) return { text:'Model details are private. Use /model <name> to change the configured model.' };
      await setSetting(tenantId,'legacy_model',arg.slice(0,100));
      return { text:`Model set to ${arg.slice(0,100)}.` };
    }
    if (name === '/name') {
      if (!arg) return { text:`My name is ${await getSetting(tenantId,'name')}. Set it with /name <name>.` };
      await setSetting(tenantId,'name',arg.slice(0,80));
      return { text:`Got it. I’ll use ${arg.slice(0,80)} as my name.` };
    }
    if (name === '/persona') {
      if (!arg) return { text:`Current persona: ${await getSetting(tenantId,'persona')}` };
      await setSetting(tenantId,'persona',arg.slice(0,1200));
      return { text:'Persona updated.' };
    }
    if (name === '/status') {
      const value = arg.toLowerCase();
      if (!['on','off'].includes(value)) return { text:'Use /status on or /status off.' };
      await setSetting(tenantId,'status_enabled',value === 'on');
      return { text:`Status automation ${value}.` };
    }
    if (name === '/emoji') {
      if (!arg) return { text:`Current status emoji: ${await getSetting(tenantId,'status_emoji')}. Set it with /emoji <emoji>.` };
      await setSetting(tenantId,'status_emoji',Array.from(arg).slice(0,2).join(''));
      return { text:'Status reaction emoji updated.' };
    }
    if (name === '/hours') {
      const range=validateTimeRange(arg.slice(0,32));
      await setSetting(tenantId,'hours',range);
      return { text:arg ? `Active hours saved: ${arg}.` : 'Active hours cleared.' };
    }
    if (name === '/quiet') {
      const range=validateTimeRange(arg.slice(0,32));
      await setSetting(tenantId,'quiet',range);
      return { text:arg ? `Quiet hours saved: ${arg}.` : 'Quiet hours cleared.' };
    }
    if (name === '/mute') {
      if (!['on','off'].includes(arg.toLowerCase())) return { text:'Use /mute on or /mute off.' };
      await setSetting(tenantId,'mute',arg.toLowerCase()==='on');
      return { text:`Replies ${arg.toLowerCase()==='on'?'muted':'unmuted'}.` };
    }
    if (name === '/timezone') {
      if (!arg) return { text:`Current timezone: ${await getSetting(tenantId,'timezone')}. Use /timezone Area/City.` };
      const check = new Intl.DateTimeFormat('en',{timeZone:arg}); check.format();
      await setSetting(tenantId,'timezone',arg);
      return { text:`Timezone set to ${arg}.` };
    }
    if (name === '/comment' || name === '/mutuals' || name === '/dry-run') {
      if (!['on','off'].includes(arg.toLowerCase())) return {text:`Use ${name} on or ${name} off.`};
      const key=name==='/comment'?'status_comment':name==='/mutuals'?'status_mutuals_only':'status_dry_run';
      await setSetting(tenantId,key,arg.toLowerCase()==='on');
      if (key==='status_dry_run' && arg.toLowerCase()==='on') await setSetting(tenantId,'status_dry_run_until','');
      return {text:`${name.slice(1)} ${arg.toLowerCase()}.`};
    }
    if (name === '/remind') {
      if (!arg) return { text:'Use /remind <when and what>, for example /remind tomorrow at 9am to call Sam.' };
      const timezone = await getSetting(tenantId,'timezone');
      const parsed = await parseReminder(arg,timezone);
      const token = await createDraft({tenantId,platform:ctx.platform,chatId:ctx.chatId,...parsed});
      const localTime=new Intl.DateTimeFormat('en',{dateStyle:'medium',timeStyle:'short',timeZone:parsed.timezone}).format(new Date(parsed.dueAt));
      return { text:`Confirm this reminder: “${parsed.body}” at ${localTime} (${parsed.timezone}).`, buttons:[[{text:'Confirm',data:`/confirm ${token}`}]], token };
    }
    if (name === '/confirm') {
      const reminder = await confirmDraft(arg,tenantId,ctx.platform,ctx.chatId);
      return reminder ? {text:`Reminder #${reminder.id} saved.`} : {text:'That reminder confirmation expired or is no longer available.'};
    }
    if (name === '/reminders') {
      const rows = await getReminders(tenantId);
      return {text:rows.length ? rows.map(r=>`#${r.id} · ${r.body} · ${new Date(r.due_at).toLocaleString('en',{timeZone:r.timezone})} (${r.timezone}; ${r.status})`).join('\n') : 'No pending reminders. Use /remind to create one.'};
    }
    if (name === '/cancel') {
      const ok = await cancelReminder(tenantId,arg);
      return {text:ok ? `Reminder #${arg} cancelled.` : 'No pending reminder with that ID.'};
    }
    if (name === '/issue' && isOwner(ctx.userId || ctx.chatId)) {
      const code = await mintInvite(ctx.userId || ctx.chatId);
      return {text:`Invite code: ${code}`};
    }
    if (name === '/revoke' && isOwner(ctx.userId || ctx.chatId)) {
      return {text:await revokeInvite(arg) ? 'Unused invite revoked.' : 'Unused invite not found.'};
    }
    if (name === '/stats' && isOwner(ctx.userId || ctx.chatId)) {
      const s = await inviteStats();
      return {text:`Tenants: ${s.tenants}; unused codes: ${s.unused_codes}; pending reminders: ${s.pending_reminders}.`};
    }
    if (name === '/approve' && isOwner(ctx.userId || ctx.chatId)) {
      const code = await approveAccessRequest(arg,ctx.userId || ctx.chatId);
      return {text:code ? `Approved. One-time invite code: ${code}` : 'Request is no longer pending.'};
    }
    if (name === '/broadcast' && isOwner(ctx.userId || ctx.chatId)) {
      return arg ? {broadcastText:arg,text:'Broadcast queued.'} : {text:'Use /broadcast <message>.'};
    }
    if (['/broadcast','/issue','/revoke','/stats','/approve'].includes(name)) return {text:'Owner command only.'};
    return {text:help};
  } catch (error) {
    return {text:`Command failed: ${error.message}`};
  }
}

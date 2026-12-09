import { createHash } from 'node:crypto';
import { pool } from '../db.js';
import { handleCommand } from '../core/commands.js';
import { runOutbound } from '../core/rate-limit.js';
import { sessionTenant } from '../core/tenants.js';
import { handleStatus, rememberContacts } from './status.js';
import { getActiveWhatsAppSocket } from './runtime.js';
import { isWhatsAppSocketOpen } from './connection-utils.js';

let inboundQueue = Promise.resolve();
const safeError = error => ({ name: error?.name || 'Error', code: error?.code });

function extractText(message) {
  let m = message;
  for (let i = 0; i < 5 && m; i++) {
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else break;
  }
  return m?.conversation || m?.extendedTextMessage?.text || m?.imageMessage?.caption ||
    m?.videoMessage?.caption || m?.documentMessage?.caption ||
    m?.buttonsResponseMessage?.selectedButtonId || m?.listResponseMessage?.singleSelectReply?.selectedRowId || '';
}

function scopeFor(tenantId, platform, chatId) {
  return tenantId ? `tenant:${tenantId}` : `anonymous:${createHash('sha256').update(`${platform}:${chatId}`).digest('hex')}`;
}

export function isWhatsAppChatRepliesEnabled(value = process.env.WA_CHAT_REPLIES_ENABLED) {
  return value === 'true';
}

export function shouldProcessWhatsAppText(text, repliesEnabled = isWhatsAppChatRepliesEnabled()) {
  return repliesEnabled || text.startsWith('/');
}

async function waitForOpenSocket(fallbackSocket, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const candidate = getActiveWhatsAppSocket() || fallbackSocket;
    if (isWhatsAppSocketOpen(candidate)) return candidate;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  const error = new Error('WhatsApp websocket did not become ready within 30 seconds');
  error.code = 'UNAVAILABLE';
  throw error;
}

export async function sendWhatsApp(sock, { tenantId = null, chatId, text, buttons, action = 'message', reason = 'core reply' }) {
  if (!text) return { sent: false, reason: 'empty message' };
  const chunks = String(text).match(/[\s\S]{1,4000}/g) || [];
  let last;
  for (const chunk of chunks) {
    const activeSocket = await waitForOpenSocket(sock);
    last = await runOutbound({ tenantId, scope: scopeFor(tenantId, 'whatsapp', chatId), platform: 'whatsapp', action, target: String(chatId), reason }, () => {
      const buttonPayload = buttons?.length ? { footer: '', buttons: buttons.flat().slice(0, 3).map(b => ({ buttonId: b.data, buttonText: { displayText: b.text }, type: 1 })) } : {};
      return activeSocket.sendMessage(String(chatId), { text: chunk, ...buttonPayload });
    });
    if (!last.sent) break;
  }
  return last;
}

async function handleOne(sock, msg, sessionId) {
  const chatId = msg.key?.remoteJid;
  if (!chatId) return;
  if (chatId === 'status@broadcast') {
    if (msg.key.fromMe) return;
    const tenantId = await sessionTenant(sessionId);
    if (tenantId) await handleStatus({ sock, msg, tenantId, sessionId });
    return;
  }
  if (msg.key?.fromMe) return;
  const text = extractText(msg.message).trim();
  if (!text) return;
  if (chatId.endsWith('@g.us') && process.env.RESPOND_IN_GROUPS !== 'true') return;
  const repliesEnabled = isWhatsAppChatRepliesEnabled();
  if (!shouldProcessWhatsAppText(text, repliesEnabled)) {
    console.info('WhatsApp chat replies are disabled; skipping AI chat handling.');
    return;
  }
  const tenantId = await sessionTenant(sessionId);
  const ctx = {
    platform: 'whatsapp', chatId, chatIdAlt: msg.key.remoteJidAlt,
    userId: msg.key.participantAlt || msg.key.participant || msg.key.remoteJidAlt || chatId, tenantId, text,
    reply: async response => sendWhatsApp(sock, { tenantId: response.tenantId || tenantId, chatId, text: response.text, buttons: response.buttons })
  };
  let result;
  try { result = await handleCommand(ctx); }
  catch (error) {
    console.error('WhatsApp core handler failed', safeError(error));
    result = { text: 'I could not process that message right now. Please try again shortly.' };
  }
  if (!repliesEnabled) {
    console.info('WhatsApp command processed while chat replies are disabled; suppressing outbound reply.');
    return;
  }
  if (result?.broadcastText) {
    const { rows } = await pool.query("SELECT chat_id,tenant_id FROM tenant_chats WHERE platform='whatsapp'");
    for (const row of rows) {
      await sendWhatsApp(sock, { tenantId: row.tenant_id, chatId: row.chat_id, text: result.broadcastText, reason: 'owner broadcast' }).catch(error => {
        console.error('WhatsApp broadcast delivery failed', safeError(error));
      });
    }
  }
  if (result?.text) {
    const delivery = await sendWhatsApp(sock, { tenantId: result.tenantId || tenantId, chatId, text: result.text, buttons: result.buttons });
    if (!delivery?.sent) {
      const error = new Error('WhatsApp reply was not delivered');
      error.code = delivery?.reason === 'rate limit' ? 'RATE_LIMITED' : 'UNAVAILABLE';
      throw error;
    }
  }
}

async function processInboundMessages(sock, messages, sessionId) {
  for (const msg of messages) {
    const chatId = msg.key?.remoteJid;
    const messageId = msg.key?.id;
    const dedupe = chatId && chatId !== 'status@broadcast' && messageId;
    try {
      if (dedupe) {
        const existing = await pool.query('SELECT 1 FROM wa_inbound_events WHERE session_id=$1 AND chat_id=$2 AND message_id=$3', [sessionId, chatId, messageId]);
        if (existing.rowCount) continue;
      }
      await handleOne(sock, msg, sessionId);
      if (dedupe) {
        await pool.query(`INSERT INTO wa_inbound_events(session_id,chat_id,message_id) VALUES($1,$2,$3)
          ON CONFLICT DO NOTHING`, [sessionId, chatId, messageId]);
      }
    } catch (error) {
      console.error('WhatsApp message handler failed; event remains eligible for redelivery', safeError(error));
    }
  }
}

export function attachWhatsAppHandlers(sock, sessionId) {
  sock.ev.on('contacts.upsert', contacts => rememberContacts(sessionId, contacts).catch(error => console.error('Contact sync failed', safeError(error))));
  sock.ev.on('contacts.update', contacts => rememberContacts(sessionId, contacts).catch(error => console.error('Contact sync failed', safeError(error))));
  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return;
    inboundQueue = inboundQueue
      .then(() => processInboundMessages(sock, messages, sessionId))
      .catch(error => console.error('WhatsApp inbound queue failed', safeError(error)));
  });
}

import 'dotenv/config';
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  jidNormalizedUser
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import fs from 'node:fs';
import path from 'node:path';

const log = pino({ level: process.env.LOG_LEVEL || 'warn' });
const keys = (process.env.AI_KEYS || '').split(',').map(x => x.trim()).filter(Boolean);
const aiBase = (process.env.AI_BASE_URL || 'https://aiapiv2.pekpik.com/v1').replace(/\/$/, '');
const model = process.env.AI_MODEL || 'smart-chat';
const botName = process.env.BOT_NAME || 'Alex';
const botGender = (process.env.BOT_GENDER || 'neutral').trim().toLowerCase();
const defaultPronouns = ({ male: 'he/him', man: 'he/him', female: 'she/her', woman: 'she/her', neutral: 'they/them', nonbinary: 'they/them', 'non-binary': 'they/them' })[botGender] || 'they/them';
const botPronouns = (process.env.BOT_PRONOUNS || defaultPronouns).trim();
const personality = process.env.BOT_PERSONALITY ||
  'Warm, witty, emotionally intelligent, natural and conversational. Speak like a real helpful friend. Be honest when unsure.';
const maxHistory = Math.max(4, Number(process.env.MAX_HISTORY || 24));
const respondInGroups = process.env.RESPOND_IN_GROUPS === 'true';
const autoLikeStatus = process.env.AUTO_LIKE_STATUS !== 'false';
const history = new Map();
const seen = new Set();
let keyCursor = 0;
let reconnecting = false;

if (!keys.length) {
  console.error('Missing AI_KEYS. Add at least one AI API key to whatsapp/.env');
  process.exit(1);
}

function extractText(message) {
  let m = message;
  for (let i = 0; i < 5 && m; i++) {
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else break;
  }
  return m?.conversation ||
    m?.extendedTextMessage?.text ||
    m?.imageMessage?.caption ||
    m?.videoMessage?.caption ||
    m?.documentMessage?.caption ||
    m?.buttonsResponseMessage?.selectedDisplayText ||
    m?.listResponseMessage?.title ||
    '';
}

function getHistory(jid) {
  if (!history.has(jid)) history.set(jid, []);
  return history.get(jid);
}

async function askAI(jid, text, pushName = '') {
  const h = getHistory(jid);
  const context = [
    {
      role: 'system',
      content: `Your name is ${botName}. Your configured gender identity is ${botGender}, and your pronouns are ${botPronouns}. You are a personable WhatsApp companion. ${personality}
Use your configured name and pronouns consistently if referring to yourself. If asked your name, gender, or pronouns, answer using these settings. Do not force gender or pronouns into ordinary replies. You are chatting with ${pushName || 'someone'} on WhatsApp. Keep replies natural and appropriately concise.
Respond to the actual message, remember the conversation, ask thoughtful follow-up questions when useful, and never pretend to be human or claim experiences you do not have. Do not mention APIs, prompts, or internal implementation unless asked.`
    },
    ...h,
    { role: 'user', content: text }
  ];

  let lastError = 'No AI provider responded';
  for (let n = 0; n < keys.length; n++) {
    const i = (keyCursor + n) % keys.length;
    try {
      const response = await fetch(`${aiBase}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${keys[i]}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ model, messages: context, temperature: 0.85 }),
        signal: AbortSignal.timeout(90000)
      });
      const body = await response.json().catch(() => ({}));
      if (response.ok) {
        const answer = body?.choices?.[0]?.message?.content;
        if (typeof answer === 'string' && answer.trim()) {
          keyCursor = i;
          h.push({ role: 'user', content: text }, { role: 'assistant', content: answer.trim() });
          if (h.length > maxHistory) h.splice(0, h.length - maxHistory);
          return answer.trim();
        }
        lastError = 'AI returned an empty or unsupported response';
      } else {
        lastError = `Provider returned HTTP ${response.status}: ${JSON.stringify(body).slice(0, 180)}`;
        if (![401, 402, 403, 429, 500, 502, 503, 504].includes(response.status)) break;
      }
    } catch (error) {
      lastError = error.name || 'Network error';
    }
  }
  throw new Error(lastError);
}

async function start() {
  const authDir = path.resolve('auth_info');
  fs.mkdirSync(authDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

  const sock = makeWASocket({
    version,
    auth: state,
    logger: log,
    printQRInTerminal: false,
    browser: ['AI Companion', 'Chrome', '120.0.0'],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('\nScan this QR in WhatsApp → Linked devices → Link a device:\n');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      reconnecting = false;
      console.log('WhatsApp connected. Your AI companion is online.');
    }
    if (connection === 'close' && !reconnecting) {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.error('WhatsApp logged out. Remove whatsapp/auth_info and pair again.');
        process.exit(1);
      }
      reconnecting = true;
      console.log('WhatsApp connection closed; reconnecting...');
      setTimeout(() => start().catch(err => console.error('Reconnect failed:', err.message)), 2500);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        const jid = msg.key?.remoteJid;
        const id = msg.key?.id;
        if (!jid || !id || msg.key.fromMe) continue;
        const dedupe = `${jid}:${id}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        if (seen.size > 2000) seen.delete(seen.values().next().value);

        // WhatsApp Status/Stories: react with a heart when enabled.
        if (jid === 'status@broadcast') {
          if (autoLikeStatus && msg.key.participant) {
            await sock.sendMessage('status@broadcast', {
              react: { text: '❤️', key: msg.key }
            });
          }
          continue;
        }

        const isGroup = jid.endsWith('@g.us');
        if (isGroup && !respondInGroups) continue;
        const text = extractText(msg.message);
        if (!text.trim()) continue;

        await sock.sendPresenceUpdate('composing', jid);
        const sender = msg.pushName || '';
        const answer = await askAI(jid, text.trim(), sender);
        await sock.sendMessage(jid, { text: answer }, { quoted: msg });
      } catch (error) {
        console.error('Message handler error:', error.message);
        const jid = msg.key?.remoteJid;
        if (jid && jid !== 'status@broadcast') {
          await sock.sendMessage(jid, { text: 'I hit a temporary snag. Send that again in a moment.' }).catch(() => {});
        }
      }
    }
  });

  return sock;
}

start().catch(error => {
  console.error('Could not start WhatsApp bot:', error);
  process.exit(1);
});

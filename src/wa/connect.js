import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  jidNormalizedUser
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { usePostgresAuthState } from '../store/auth-state.js';
import { createTenantForSession } from '../core/tenants.js';
import { attachWhatsAppHandlers } from './messages.js';
import { setWhatsAppSocket } from './runtime.js';

const log = pino({ level: process.env.LOG_LEVEL || 'info' });
const MAX_BACKOFF_MS = 5 * 60_000;
let stopped = false;
let reconnectTimer;
let retryCount = 0;
let currentSocket;
let connected = false;

function retryDelay() {
  const ceiling = Math.min(MAX_BACKOFF_MS, 2_500 * (2 ** Math.min(retryCount++, 10)));
  return Math.floor(ceiling * (0.75 + Math.random() * 0.5));
}

function scheduleReconnect() {
  if (stopped || reconnectTimer) return;
  const delay = retryDelay();
  log.warn({ delay }, 'WhatsApp reconnect scheduled');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connectOnce().catch(error => {
      log.error({ err: error }, 'WhatsApp connect attempt failed');
      scheduleReconnect();
    });
  }, delay);
  reconnectTimer.unref?.();
}

async function connectOnce() {
  if (stopped) return;
  const sessionId = process.env.WA_SESSION_ID;
  const { state, saveCreds } = await usePostgresAuthState(sessionId);
  const { version } = await fetchLatestBaileysVersion().catch(error => {
    log.warn({ err: error }, 'Could not fetch latest Baileys version; using library default');
    return { version: undefined };
  });
  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, log)
    },
    logger: log,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    connectTimeoutMs: 60_000,
    defaultQueryTimeoutMs: 60_000
  });
  currentSocket = sock;
  setWhatsAppSocket(sock);
  connected = false;
  attachWhatsAppHandlers(sock, sessionId);
  let initialized = false;
  let pairingCodeRequested = false;
  sock.ev.on('creds.update', () => saveCreds().catch(error => log.error({ err: error }, 'Failed saving WhatsApp credentials')));

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      const pairingNumber = (process.env.WA_PAIRING_NUMBER || '').trim();
      if (pairingNumber && !state.creds.registered && !pairingCodeRequested) {
        pairingCodeRequested = true;
        sock.requestPairingCode(pairingNumber).then(code => {
          console.log('\nWhatsApp pairing code (keep this private):', code);
          console.log('In WhatsApp, open Linked devices → Link a device → Link with phone number instead.\n');
        }).catch(error => {
          log.error({ err: error }, 'Could not request WhatsApp pairing code; showing QR fallback');
          console.log('\nScan this QR in WhatsApp → Linked devices → Link a device:\n');
          qrcode.generate(qr, { small: true });
        });
      } else if (!pairingNumber) {
        console.log('\nScan this QR in WhatsApp → Linked devices → Link a device:\n');
        qrcode.generate(qr, { small: true });
      }
    }
    if (connection === 'open') {
      retryCount = 0;
      connected = true;
      log.info({ sessionId, jid: sock.user?.id }, 'WhatsApp connected');
      if (!initialized) {
        initialized = true;
        createTenantForSession(sessionId, sock.user?.id ? jidNormalizedUser(sock.user.id) : null).catch(error => {
          log.error({ err: error, sessionId }, 'Could not initialize WhatsApp session tenant');
          try { sock.end(error); } catch { /* reconnect path handles recovery */ }
        });
      }
    }
    if (connection !== 'close') return;
    connected = false;
    const code = lastDisconnect?.error?.output?.statusCode;
    if (code === DisconnectReason.loggedOut) {
      stopped = true;
      log.fatal({ sessionId, code }, 'WhatsApp logged out; automatic reconnect halted. Re-pairing is required.');
      return;
    }
    if (currentSocket === sock) {
      currentSocket = undefined;
      setWhatsAppSocket(undefined);
    }
    log.warn({ sessionId, code, wsReadyState: sock.ws?.readyState, err: lastDisconnect?.error }, 'WhatsApp connection closed');
    scheduleReconnect();
  });
  return sock;
}

export async function connectWhatsApp() {
  if (!process.env.WA_SESSION_ID?.trim()) throw new Error('WA_SESSION_ID is required for persistent WhatsApp auth');
  const pairingNumber = (process.env.WA_PAIRING_NUMBER || '').trim();
  if (pairingNumber && !/^\d{8,15}$/.test(pairingNumber)) {
    throw new Error('WA_PAIRING_NUMBER must contain 8 to 15 digits with country code and no +, spaces, or punctuation');
  }
  stopped = false;
  try { return await connectOnce(); }
  catch (error) {
    log.error({ err:error },'Initial WhatsApp connection failed; scheduling retry');
    scheduleReconnect();
    return null;
  }
}

export function getWhatsAppSocket() {
  return currentSocket;
}

export function getWhatsAppState() {
  return connected && currentSocket?.ws?.readyState === 1 ? 'connected' : 'starting';
}

export function stopWhatsApp() {
  stopped = true;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  connected = false;
  try { currentSocket?.end(new Error('Process shutting down')); } catch { /* shutdown is best effort */ }
  currentSocket = undefined;
  setWhatsAppSocket(undefined);
}

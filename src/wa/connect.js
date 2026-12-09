import makeWASocket, {
  DisconnectReason,
  makeCacheableSignalKeyStore,
  jidNormalizedUser
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { usePostgresAuthState } from '../store/auth-state.js';
import { createTenantForSession } from '../core/tenants.js';
import { attachWhatsAppHandlers } from './messages.js';
import { setWhatsAppSocket } from './runtime.js';
import { createRetryBackoff, createSingleFlight, isWhatsAppSocketOpen } from './connection-utils.js';

const log = pino({
  level: process.env.LOG_LEVEL || 'info',
  redact: { paths: ['node.username'], censor: '[redacted]' }
});
const STABLE_CONNECTION_MS = 60_000;
const retryBackoff = createRetryBackoff({ initialDelayMs: 2_500, maxDelayMs: 5 * 60_000 });
const runSingleFlight = createSingleFlight();
let stopped = true;
let generation = 0;
let attemptNumber = 0;
let connectionState = 'idle';
let reconnectTimer;
let stableTimer;
let currentSocket;
let currentSocketGeneration;
let connected = false;

function isLifecycleCurrent(candidateGeneration) {
  return !stopped && generation === candidateGeneration;
}

function transition(next, fields = {}) {
  if (connectionState === next) return;
  connectionState = next;
  log.info({ state: next, ...fields }, 'WhatsApp connection state changed');
}

function clearReconnectTimer() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
}

function clearStableTimer() {
  if (stableTimer) clearTimeout(stableTimer);
  stableTimer = undefined;
}

function releaseSocket(sock) {
  if (currentSocket !== sock) return false;
  currentSocket = undefined;
  currentSocketGeneration = undefined;
  setWhatsAppSocket(undefined);
  return true;
}

function scheduleReconnect(candidateGeneration, attemptLog = log) {
  if (!isLifecycleCurrent(candidateGeneration) || reconnectTimer) return;
  const delay = retryBackoff.next();
  transition('backoff', { retry: retryBackoff.retries, delayMs: delay });
  attemptLog.warn({ retry: retryBackoff.retries, delayMs: delay }, 'WhatsApp reconnect scheduled');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    if (isLifecycleCurrent(candidateGeneration)) void connectOnce();
  }, delay);
  reconnectTimer.unref?.();
}

async function createSocket(candidateGeneration, attempt, sessionId, attemptLog) {
  let phase = 'auth_state';
  attemptLog.info({ phase }, 'WhatsApp initialization started');
  const { state, saveCreds } = await usePostgresAuthState(sessionId, { logger: attemptLog });
  if (!isLifecycleCurrent(candidateGeneration)) return null;

  phase = 'socket_create';
  attemptLog.info({ phase, webVersion: 'bundled-with-baileys' }, 'Creating Baileys socket with its bundled WhatsApp Web version');
  const sock = makeWASocket({
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, attemptLog)
    },
    logger: attemptLog,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    connectTimeoutMs: 60_000,
    defaultQueryTimeoutMs: 60_000
  });

  if (!isLifecycleCurrent(candidateGeneration)) {
    try { sock.end(new Error('Stale WhatsApp initialization')); } catch { /* stale socket cleanup is best effort */ }
    return null;
  }

  currentSocket = sock;
  currentSocketGeneration = candidateGeneration;
  setWhatsAppSocket(sock);
  connected = false;
  transition('connecting', { attempt });
  attachWhatsAppHandlers(sock, sessionId);

  let tenantInitializationStarted = false;
  let pairingCodeRequested = false;
  sock.ev.on('creds.update', () => saveCreds().catch(error => {
    attemptLog.error({ phase: 'save_credentials', err: error }, 'Failed saving WhatsApp credentials');
  }));

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    const ownsSocket = currentSocket === sock && currentSocketGeneration === candidateGeneration &&
      isLifecycleCurrent(candidateGeneration);
    if (!ownsSocket) {
      if (connection === 'open' || connection === 'close') {
        attemptLog.debug({ connection }, 'Ignoring update from stale WhatsApp socket');
      }
      return;
    }

    if (qr) {
      const pairingNumber = (process.env.WA_PAIRING_NUMBER || '').trim();
      if (pairingNumber && !state.creds.registered && !pairingCodeRequested) {
        pairingCodeRequested = true;
        sock.requestPairingCode(pairingNumber).then(code => {
          console.log('\nWhatsApp pairing code (keep this private):', code);
          console.log('In WhatsApp, open Linked devices → Link a device → Link with phone number instead.\n');
        }).catch(error => {
          attemptLog.error({ phase: 'pairing_code', err: error }, 'Could not request WhatsApp pairing code; showing QR fallback');
          console.log('\nScan this QR in WhatsApp → Linked devices → Link a device:\n');
          qrcode.generate(qr, { small: true });
        });
      } else if (!pairingNumber) {
        console.log('\nScan this QR in WhatsApp → Linked devices → Link a device:\n');
        qrcode.generate(qr, { small: true });
      }
    }

    if (connection === 'open') {
      connected = true;
      transition('open', { attempt });
      attemptLog.info({ phase: 'post_open' }, 'WhatsApp websocket opened; Baileys post-open queries are running');
      clearStableTimer();
      stableTimer = setTimeout(() => {
        if (currentSocket === sock && currentSocketGeneration === candidateGeneration && connected) {
          retryBackoff.reset();
          attemptLog.info({ stableForMs: STABLE_CONNECTION_MS }, 'WhatsApp connection stable; retry backoff reset');
        }
      }, STABLE_CONNECTION_MS);
      stableTimer.unref?.();

      if (!tenantInitializationStarted) {
        tenantInitializationStarted = true;
        const ownJid = sock.user?.phoneNumber || sock.user?.id;
        createTenantForSession(sessionId, ownJid ? jidNormalizedUser(ownJid) : null).catch(error => {
          attemptLog.error({ phase: 'tenant_initialization', err: error }, 'Could not initialize WhatsApp session tenant');
          if (currentSocket === sock && currentSocketGeneration === candidateGeneration) {
            try { sock.end(error); } catch { /* close handler owns recovery */ }
          }
        });
      }
    }

    if (connection !== 'close') return;
    connected = false;
    clearStableTimer();
    releaseSocket(sock);
    const code = lastDisconnect?.error?.output?.statusCode;
    const error = lastDisconnect?.error;
    attemptLog.warn({ code, errorName: error?.name, errorMessage: error?.message }, 'WhatsApp websocket closed');

    if (code === DisconnectReason.loggedOut) {
      stopped = true;
      generation += 1;
      clearReconnectTimer();
      transition('logged_out', { code });
      attemptLog.fatal({ code }, 'WhatsApp logged out; automatic reconnect halted. Existing credentials were preserved. Re-pairing is required.');
      return;
    }

    scheduleReconnect(candidateGeneration, attemptLog);
  });

  return sock;
}

function connectOnce() {
  if (stopped) return Promise.resolve(null);
  if (currentSocket) return Promise.resolve(currentSocket);
  return runSingleFlight(async () => {
    if (!isLifecycleCurrent(generation) || currentSocket) return currentSocket || null;
    const candidateGeneration = generation;
    const attempt = ++attemptNumber;
    const sessionId = process.env.WA_SESSION_ID.trim();
    const attemptLog = log.child({ adapter: 'whatsapp', attempt, sessionId });
    try {
      return await createSocket(candidateGeneration, attempt, sessionId, attemptLog);
    } catch (error) {
      if (isLifecycleCurrent(candidateGeneration)) {
        attemptLog.error({ phase: 'initialization', err: error }, 'WhatsApp initialization attempt failed');
        scheduleReconnect(candidateGeneration, attemptLog);
      }
      return null;
    }
  }, generation);
}

export function connectWhatsApp() {
  if (!process.env.WA_SESSION_ID?.trim()) throw new Error('WA_SESSION_ID is required for persistent WhatsApp auth');
  const pairingNumber = (process.env.WA_PAIRING_NUMBER || '').trim();
  if (pairingNumber && !/^\d{8,15}$/.test(pairingNumber)) {
    throw new Error('WA_PAIRING_NUMBER must contain 8 to 15 digits with country code and no +, spaces, or punctuation');
  }
  if (stopped) {
    stopped = false;
    generation += 1;
    transition('starting');
  }
  clearReconnectTimer();
  return connectOnce();
}

export function getWhatsAppSocket() {
  return currentSocket;
}

export function getWhatsAppState() {
  if (connected && isWhatsAppSocketOpen(currentSocket)) return 'connected';
  if (connectionState === 'logged_out' || connectionState === 'stopped') return connectionState;
  return 'starting';
}

export function stopWhatsApp() {
  stopped = true;
  generation += 1;
  clearReconnectTimer();
  clearStableTimer();
  connected = false;
  const sock = currentSocket;
  currentSocket = undefined;
  currentSocketGeneration = undefined;
  setWhatsAppSocket(undefined);
  transition('stopped');
  try { sock?.end(new Error('Process shutting down')); } catch { /* shutdown is best effort */ }
}

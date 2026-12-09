import { initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys';
import { pool as defaultPool } from '../db.js';

const sessionQueues = new Map();
const RETRYABLE_SQLSTATES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '55P03', // lock_not_available
  '53300', // too_many_connections
  '57014', // query_canceled
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03'  // cannot_connect_now
]);

function decode(value) {
  if (value == null) return null;
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  return JSON.parse(raw, BufferJSON.reviver);
}

function encode(value) {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
}

function sessionQueue(sessionId) {
  let run = sessionQueues.get(sessionId);
  if (!run) {
    let tail = Promise.resolve();
    run = operation => {
      const current = tail.then(operation);
      tail = current.catch(() => undefined);
      return current;
    };
    sessionQueues.set(sessionId, run);
  }
  return run;
}

function isConnectionFailure(error) {
  const code = String(error?.code || '');
  return code.startsWith('08') || [
    'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND'
  ].includes(code);
}

function isRetryable(error) {
  const code = String(error?.code || '');
  if (code.startsWith('08') || RETRYABLE_SQLSTATES.has(code) || isConnectionFailure(error)) return true;
  return /timeout exceeded when trying to connect|connection terminated|connection timeout|socket hang up/i
    .test(String(error?.message || ''));
}

function log(logger, level, fields, message) {
  if (typeof logger?.[level] === 'function') logger[level](fields, message);
}

async function withRetry({ logger, operation, batchSize, maxAttempts, retryBaseDelayMs, retryMaxDelayMs, random, sleep }, work) {
  const startedAt = Date.now();
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const result = await work();
      if (attempt > 1) {
        log(logger, 'info', { operation, attempt, batchSize, durationMs: Date.now() - startedAt },
          'PostgreSQL WhatsApp auth-state operation recovered');
      }
      return result;
    } catch (error) {
      const fields = {
        operation,
        attempt,
        maxAttempts,
        batchSize,
        errorName: error?.name || 'Error',
        errorCode: error?.code || 'unknown'
      };
      if (!isRetryable(error) || attempt === maxAttempts) {
        log(logger, 'error', { ...fields, durationMs: Date.now() - startedAt },
          'PostgreSQL WhatsApp auth-state operation failed');
        throw error;
      }
      const ceiling = Math.min(retryMaxDelayMs, retryBaseDelayMs * (2 ** (attempt - 1)));
      const delayMs = Math.floor(ceiling * (0.75 + random() * 0.5));
      log(logger, 'warn', { ...fields, delayMs },
        'Transient PostgreSQL WhatsApp auth-state failure; retrying');
      await sleep(delayMs);
    }
  }
}

async function inSessionTransaction(database, sessionId, apply) {
  const client = await database.connect();
  let inTransaction = false;
  let releaseError;
  try {
    await client.query('BEGIN');
    inTransaction = true;
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('wa-auth:' || $1, 0::bigint))",
      [sessionId]
    );
    const result = await apply(client);
    await client.query('COMMIT');
    inTransaction = false;
    return result;
  } catch (error) {
    if (inTransaction) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        releaseError = rollbackError;
      }
    }
    if (isConnectionFailure(error)) releaseError = error;
    throw error;
  } finally {
    client.release(releaseError);
  }
}

async function upsertRows(client, sessionId, rows) {
  if (!rows.length) return;
  await client.query(`
    INSERT INTO wa_auth(session_id, id, data)
    SELECT $1, item.id, item.data
    FROM jsonb_to_recordset($2::jsonb) AS item(id text, data jsonb)
    ON CONFLICT (session_id, id)
    DO UPDATE SET data = EXCLUDED.data, updated_at = now()
  `, [sessionId, JSON.stringify(rows)]);
}

export async function usePostgresAuthState(sessionId, {
  database = defaultPool,
  logger = console,
  maxWriteAttempts = 4,
  retryBaseDelayMs = 100,
  retryMaxDelayMs = 1_500,
  random = Math.random,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
} = {}) {
  if (!sessionId?.trim()) throw new Error('WA_SESSION_ID is required for persistent WhatsApp auth');
  const sid = sessionId.trim();
  const serializeMutation = sessionQueue(sid);
  const retryOptions = { logger, maxAttempts: maxWriteAttempts, retryBaseDelayMs, retryMaxDelayMs, random, sleep };

  const read = async id => withRetry(
    { ...retryOptions, operation: 'read_credential', batchSize: 1 },
    async () => {
      const { rows } = await database.query(
        'SELECT data FROM wa_auth WHERE session_id=$1 AND id=$2',
        [sid, id]
      );
      return rows.length ? decode(rows[0].data) : null;
    }
  );

  const persist = (operation, batchSize, apply) => serializeMutation(() => withRetry(
    { ...retryOptions, operation, batchSize },
    () => inSessionTransaction(database, sid, apply)
  ));

  const creds = await read('creds') || initAuthCreds();
  const keys = {
    get: async (type, ids) => {
      if (!ids.length) return {};
      const requested = new Map(ids.map(id => [`${type}-${id}`, String(id)]));
      return withRetry(
        { ...retryOptions, operation: 'read_signal_keys', batchSize: ids.length },
        async () => {
          const { rows } = await database.query(
            'SELECT id, data FROM wa_auth WHERE session_id=$1 AND id=ANY($2::text[])',
            [sid, [...requested.keys()]]
          );
          const out = {};
          for (const row of rows) {
            const originalId = requested.get(row.id);
            if (originalId !== undefined && row.data != null) {
              let value = decode(row.data);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              out[originalId] = value;
            }
          }
          return out;
        }
      );
    },
    set: async data => {
      const upserts = [];
      const deletes = [];
      const appStateChanges = Object.entries(data?.['app-state-sync-key'] || {});
      let batchSize = 0;
      for (const [type, entries] of Object.entries(data || {})) {
        for (const [id, value] of Object.entries(entries || {})) {
          const key = `${type}-${id}`;
          batchSize += 1;
          if (value == null) deletes.push(key);
          else upserts.push({ id: key, data: encode(value) });
        }
      }
      if (!batchSize) return;
      await persist('write_signal_keys', batchSize, async client => {
        if (deletes.length) {
          await client.query(
            'DELETE FROM wa_auth WHERE session_id=$1 AND id=ANY($2::text[])',
            [sid, deletes]
          );
        }
        await upsertRows(client, sid, upserts);
      });
      const persistedCount = appStateChanges.filter(([, value]) => value != null).length;
      const deletedCount = appStateChanges.length - persistedCount;
      if (appStateChanges.length) {
        log(logger, 'info', { persistedCount, deletedCount },
          'PostgreSQL WhatsApp app-state sync-key mutations committed');
      }
    }
  };

  return {
    state: { creds, keys },
    saveCreds: () => persist('write_credentials', 1, client => upsertRows(client, sid, [
      { id: 'creds', data: encode(creds) }
    ]))
  };
}

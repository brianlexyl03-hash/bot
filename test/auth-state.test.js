import test from 'node:test';
import assert from 'node:assert/strict';
import { addTransactionCapability, makeCacheableSignalKeyStore, proto } from '@whiskeysockets/baileys';
import { usePostgresAuthState } from '../src/store/auth-state.js';

const clone = value => JSON.parse(JSON.stringify(value));
const dbKey = (sessionId, id) => `${sessionId}\u0000${id}`;

function createMemoryPool({ failCommitCount = 0 } = {}) {
  const rows = new Map();
  const advisoryLockTails = new Map();
  const stats = {
    begins: 0,
    commits: 0,
    rollbacks: 0,
    upsertStatements: 0,
    maxActiveTransactions: 0,
    activeTransactions: 0,
    maxActiveSessionLocks: 0,
    activeSessionLocks: 0
  };
  let failNextBatch;

  async function acquireAdvisoryLock(sessionId) {
    const previous = advisoryLockTails.get(sessionId) || Promise.resolve();
    let unlock;
    const held = new Promise(resolve => { unlock = resolve; });
    const tail = previous.then(() => held);
    advisoryLockTails.set(sessionId, tail);
    await previous;
    stats.activeSessionLocks += 1;
    stats.maxActiveSessionLocks = Math.max(stats.maxActiveSessionLocks, stats.activeSessionLocks);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      stats.activeSessionLocks -= 1;
      unlock();
      if (advisoryLockTails.get(sessionId) === tail) {
        tail.then(() => {
          if (advisoryLockTails.get(sessionId) === tail) advisoryLockTails.delete(sessionId);
        });
      }
    };
  }

  const pool = {
    stats,
    rows,
    failNextBatch(error) { failNextBatch = error; },
    async query(sql, params = []) {
      if (sql.includes('SELECT data FROM wa_auth')) {
        const data = rows.get(dbKey(params[0], params[1]));
        return { rows: data === undefined ? [] : [{ data: clone(data) }] };
      }
      if (sql.includes('SELECT id, data FROM wa_auth')) {
        const wanted = new Set(params[1]);
        const result = [];
        for (const id of wanted) {
          const data = rows.get(dbKey(params[0], id));
          if (data !== undefined) result.push({ id, data: clone(data) });
        }
        return { rows: result };
      }
      throw new Error(`Unexpected pool query: ${sql.trim()}`);
    },
    async connect() {
      let inTransaction = false;
      let staged = [];
      let releaseAdvisoryLock;
      const finishTransaction = () => {
        if (!inTransaction) return;
        inTransaction = false;
        stats.activeTransactions -= 1;
        releaseAdvisoryLock?.();
        releaseAdvisoryLock = undefined;
      };
      return {
        async query(sql, params = []) {
          const normalized = sql.trim().replace(/\s+/g, ' ');
          if (normalized === 'BEGIN') {
            inTransaction = true;
            staged = [];
            stats.begins += 1;
            stats.activeTransactions += 1;
            stats.maxActiveTransactions = Math.max(stats.maxActiveTransactions, stats.activeTransactions);
            return { rows: [] };
          }
          if (normalized.includes('pg_advisory_xact_lock')) {
            releaseAdvisoryLock = await acquireAdvisoryLock(params[0]);
            return { rows: [{ pg_advisory_xact_lock: null }] };
          }
          if (normalized.startsWith('DELETE FROM wa_auth')) {
            staged.push({ action: 'delete', sessionId: params[0], ids: [...params[1]] });
            return { rows: [] };
          }
          if (normalized.startsWith('INSERT INTO wa_auth')) {
            stats.upsertStatements += 1;
            if (failNextBatch) {
              const error = failNextBatch;
              failNextBatch = undefined;
              throw error;
            }
            staged.push({ action: 'upsert', sessionId: params[0], rows: JSON.parse(params[1]) });
            return { rows: [] };
          }
          if (normalized === 'COMMIT') {
            stats.commits += 1;
            if (failCommitCount > 0) {
              failCommitCount -= 1;
              throw Object.assign(new Error('transient connection loss'), { code: '08006' });
            }
            for (const operation of staged) {
              if (operation.action === 'delete') {
                for (const id of operation.ids) rows.delete(dbKey(operation.sessionId, id));
              } else {
                for (const row of operation.rows) rows.set(dbKey(operation.sessionId, row.id), clone(row.data));
              }
            }
            staged = [];
            finishTransaction();
            return { rows: [] };
          }
          if (normalized === 'ROLLBACK') {
            stats.rollbacks += 1;
            staged = [];
            finishTransaction();
            return { rows: [] };
          }
          throw new Error(`Unexpected client query: ${normalized}`);
        },
        release() {
          finishTransaction();
        }
      };
    }
  };
  return pool;
}

function makeLogger() {
  const entries = [];
  const logger = Object.fromEntries(['info', 'warn', 'error'].map(level => [
    level,
    (fields, message) => entries.push({ level, fields, message })
  ]));
  return { logger, entries };
}

function adapterOptions(database, logger) {
  return {
    database,
    logger,
    maxWriteAttempts: 3,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 1,
    random: () => 0,
    sleep: async () => {}
  };
}

test('batches auth-key writes atomically and round-trips BufferJSON values', async () => {
  const database = createMemoryPool();
  const { state } = await usePostgresAuthState('auth-test-batch', adapterOptions(database, makeLogger().logger));

  await state.keys.set({
    session: {
      peerA: { key: Buffer.from([1, 2, 3]) },
      peerB: { key: Buffer.from([4, 5, 6]) }
    },
    'pre-key': { '17': { privateKey: Buffer.from([7, 8, 9]) } }
  });

  assert.equal(database.stats.begins, 1);
  assert.equal(database.stats.upsertStatements, 1);
  const sessions = await state.keys.get('session', ['peerA', 'peerB', 'missing']);
  const prekeys = await state.keys.get('pre-key', ['17']);
  assert.deepEqual(sessions.peerA.key, Buffer.from([1, 2, 3]));
  assert.deepEqual(sessions.peerB.key, Buffer.from([4, 5, 6]));
  assert.equal('missing' in sessions, false);
  assert.deepEqual(prekeys['17'].privateKey, Buffer.from([7, 8, 9]));
});

test('persists app-state sync keys as protobufs and retrieves them through Baileys cache', async () => {
  const database = createMemoryPool();
  const { logger, entries } = makeLogger();
  const writer = await usePostgresAuthState('auth-test-app-state-key', adapterOptions(database, logger));
  const keyData = Buffer.from([9, 8, 7, 6]);
  const protobufKey = proto.Message.AppStateSyncKeyData.fromObject({ keyData });
  const transactionLogger = { trace() {}, warn() {}, error() {} };
  const keyStore = addTransactionCapability(
    makeCacheableSignalKeyStore(writer.state.keys),
    transactionLogger,
    { maxCommitRetries: 2, delayBetweenTriesMs: 0 }
  );

  await keyStore.transaction(async () => {
    await keyStore.set({ 'app-state-sync-key': { 'a2V5LWlk': protobufKey } });
  }, 'share-event');

  const reader = await usePostgresAuthState('auth-test-app-state-key', adapterOptions(database, logger));
  const cachedKeys = makeCacheableSignalKeyStore(reader.state.keys);
  const result = await cachedKeys.get('app-state-sync-key', ['a2V5LWlk', 'missing']);

  assert.ok(result['a2V5LWlk'] instanceof proto.Message.AppStateSyncKeyData);
  assert.deepEqual(result['a2V5LWlk'].keyData, keyData);
  assert.equal('missing' in result, false);
  assert.equal(entries.some(entry => entry.message === 'PostgreSQL WhatsApp app-state sync-key mutations committed'), true);
  assert.deepEqual(entries.find(entry => entry.message === 'PostgreSQL WhatsApp app-state sync-key mutations committed').fields,
    { persistedCount: 1, deletedCount: 0 });
});

test('serializes concurrent writes and retries a transient PostgreSQL failure', async () => {
  const database = createMemoryPool({ failCommitCount: 1 });
  const { logger, entries } = makeLogger();
  const { state, saveCreds } = await usePostgresAuthState('auth-test-queue', adapterOptions(database, logger));

  await Promise.all([
    state.keys.set({ session: { first: { value: 1 } } }),
    saveCreds(),
    state.keys.set({ session: { second: { value: 2 } } })
  ]);

  assert.equal(database.stats.maxActiveTransactions, 1);
  assert.equal(database.stats.rollbacks, 1);
  assert.equal(database.stats.commits, 4);
  assert.equal(entries.some(entry => entry.message.includes('retrying')), true);
  assert.equal(entries.some(entry => entry.message.includes('recovered')), true);
  const keys = await state.keys.get('session', ['first', 'second']);
  assert.deepEqual(keys, { first: { value: 1 }, second: { value: 2 } });
});

test('serializes writes from independent adapter instances with the PostgreSQL session lock', async () => {
  const database = createMemoryPool();
  const separateModuleInstance = await import('../src/store/auth-state.js?independent-process');
  const first = await usePostgresAuthState('auth-test-cross-process', adapterOptions(database, makeLogger().logger));
  const second = await separateModuleInstance.usePostgresAuthState(
    'auth-test-cross-process', adapterOptions(database, makeLogger().logger)
  );

  await Promise.all([
    first.state.keys.set({ session: { firstWriter: { value: 1 } } }),
    second.state.keys.set({ session: { secondWriter: { value: 2 } } })
  ]);

  assert.equal(database.stats.maxActiveSessionLocks, 1);
  assert.equal(database.stats.activeSessionLocks, 0);
  const stored = await first.state.keys.get('session', ['firstWriter', 'secondWriter']);
  assert.deepEqual(stored, { firstWriter: { value: 1 }, secondWriter: { value: 2 } });
});

test('rolls back mixed deletes and upserts when one batch statement fails', async () => {
  const database = createMemoryPool();
  const { state } = await usePostgresAuthState('auth-test-rollback', adapterOptions(database, makeLogger().logger));
  await state.keys.set({ session: { keep: { value: 'original' } } });
  database.failNextBatch(Object.assign(new Error('invalid mutation'), { code: '23514' }));

  await assert.rejects(
    state.keys.set({ session: { keep: null, newKey: { value: 'new' } } }),
    /invalid mutation/
  );

  const result = await state.keys.get('session', ['keep', 'newKey']);
  assert.deepEqual(result, { keep: { value: 'original' } });
  assert.equal(database.stats.rollbacks, 1);
});

const BOT_RUNTIME_LOCK_ID = '94827364021357';

export async function tryAcquireBotRuntimeLock(pool) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
      [BOT_RUNTIME_LOCK_ID]
    );
    if (rows[0]?.acquired) return client;
    client.release();
    return null;
  } catch (error) {
    client.release(error);
    throw error;
  }
}

export async function releaseBotRuntimeLock(client) {
  if (!client) return;
  try {
    await client.query(
      'SELECT pg_advisory_unlock($1::bigint)',
      [BOT_RUNTIME_LOCK_ID]
    );
  } finally {
    client.release();
  }
}

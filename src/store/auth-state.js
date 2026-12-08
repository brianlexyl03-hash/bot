import { initAuthCreds, BufferJSON } from '@whiskeysockets/baileys';
import { pool } from '../db.js';

function decode(value) {
  if (value == null) return null;
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  return JSON.parse(raw, BufferJSON.reviver);
}

function encode(value) {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
}

export async function usePostgresAuthState(sessionId) {
  if (!sessionId?.trim()) throw new Error('WA_SESSION_ID is required for persistent WhatsApp auth');
  const sid = sessionId.trim();
  const read = async (id) => {
    const { rows } = await pool.query('SELECT data FROM wa_auth WHERE session_id=$1 AND id=$2', [sid, id]);
    return rows.length ? decode(rows[0].data) : null;
  };
  const write = async (id, data) => {
    await pool.query(`INSERT INTO wa_auth(session_id,id,data) VALUES($1,$2,$3::jsonb)
      ON CONFLICT(session_id,id) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`, [sid, id, JSON.stringify(encode(data))]);
  };
  const creds = await read('creds') || initAuthCreds();
  const keys = {
    get: async (type, ids) => {
      const out = {};
      await Promise.all(ids.map(async id => { out[id] = await read(`${type}-${id}`) || undefined; }));
      return out;
    },
    set: async (data) => {
      const writes = [];
      for (const [type, entries] of Object.entries(data || {})) {
        for (const [id, value] of Object.entries(entries || {})) {
          const key = `${type}-${id}`;
          writes.push(value == null
            ? pool.query('DELETE FROM wa_auth WHERE session_id=$1 AND id=$2', [sid, key])
            : write(key, value));
        }
      }
      await Promise.all(writes);
    }
  };
  return {
    state: { creds, keys },
    saveCreds: () => write('creds', creds)
  };
}

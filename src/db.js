import pg from 'pg';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { Pool } = pg;
const sslMode = process.env.PGSSLMODE;
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: sslMode === 'disable' ? false : (sslMode === 'require' ? { rejectUnauthorized: false } : sslMode === 'verify-full' ? { rejectUnauthorized: true } : undefined),
  max: Number(process.env.PGPOOL_MAX || 10),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000
});

export async function runMigrations() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.resolve(here, '../migrations');
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(72401823654::bigint)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const files = (await fs.readdir(dir)).filter(x => /^\d+.*\.sql$/.test(x)).sort();
    for (const name of files) {
      await client.query('BEGIN');
      try {
        const exists = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
        if (!exists.rowCount) {
          await client.query(await fs.readFile(path.join(dir, name), 'utf8'));
          await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [name]);
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(72401823654::bigint)').catch(() => {});
    client.release();
  }
}

export async function closeDb() {
  await pool.end();
}

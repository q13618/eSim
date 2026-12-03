// libSQL: a SQLite file (data/store.db locally, /data/store.db on Render's
// persistent disk). Setting TURSO_DATABASE_URL switches to a hosted database.
import { createClient } from '@libsql/client';
import { mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const url = process.env.TURSO_DATABASE_URL || process.env.DATABASE_URL || 'file:data/store.db';
if (url.startsWith('file:data/')) mkdirSync('data', { recursive: true });
const client = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN });

await client.executeMultiple(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  balance_cents INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sims (
  id INTEGER PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL,
  status TEXT NOT NULL,            -- pending | ready
  telnyx_sim_id TEXT,
  iccid TEXT,
  limit_set INTEGER NOT NULL DEFAULT 0,
  activation_code TEXT,
  voice_requested INTEGER NOT NULL DEFAULT 0,
  phone_number TEXT,
  emailed INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

// Columns added after the first release. SQLite has no ADD COLUMN IF NOT EXISTS.
for (const column of ['voice_enabled INTEGER NOT NULL DEFAULT 0', 'install_status TEXT']) {
  try { await client.execute(`ALTER TABLE sims ADD COLUMN ${column}`); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
}

const exec = (sql, args) => client.execute({ sql, args });
export const q = {
  one: async (sql, ...a) => (await exec(sql, a)).rows[0],
  all: async (sql, ...a) => (await exec(sql, a)).rows,
  run: async (sql, ...a) => {
    const r = await exec(sql, a);
    return { changes: r.rowsAffected, lastInsertRowid: Number(r.lastInsertRowid) };
  },
};
export const now = () => new Date().toISOString();
export const later = (sec) => new Date(Date.now() + sec * 1000).toISOString();
export const token = (bytes = 24) => randomBytes(bytes).toString('base64url');

// Random secret that survives restarts (signs the password-wall cookie).
await q.run("INSERT OR IGNORE INTO kv (key, value) VALUES ('secret', ?)", token(32));
export const SECRET = (await q.one("SELECT value FROM kv WHERE key = 'secret'")).value;

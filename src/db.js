import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { config } from './config.js';

if (config.dbPath !== ':memory:') mkdirSync(dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  balance_micros INTEGER NOT NULL DEFAULT 0,
  low_balance_notified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL,            -- pending_payment | provisioning | active | failed
  activation_fee_micros INTEGER NOT NULL,
  topup_micros INTEGER NOT NULL,
  total_micros INTEGER NOT NULL,
  lang TEXT NOT NULL DEFAULT 'zh',
  created_at TEXT NOT NULL,
  paid_at TEXT
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,              -- order | topup
  order_id INTEGER REFERENCES orders(id),
  amount_micros INTEGER NOT NULL,
  provider TEXT NOT NULL,          -- stripe | mock
  provider_ref TEXT,
  status TEXT NOT NULL,            -- pending | paid
  created_at TEXT NOT NULL,
  paid_at TEXT
);
CREATE TABLE IF NOT EXISTS sims (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  order_id INTEGER NOT NULL REFERENCES orders(id),
  telnyx_sim_id TEXT UNIQUE,
  iccid TEXT,
  activation_code TEXT,
  phone_number TEXT,
  status TEXT NOT NULL,            -- provisioning | active | data_capped | suspended | failed
  telnyx_status TEXT,
  install_status TEXT,
  data_limit_mb REAL,
  period_data_mb REAL NOT NULL DEFAULT 0,   -- usage Telnyx reports for the current cycle
  billed_data_mb REAL NOT NULL DEFAULT 0,   -- portion of period_data_mb already charged
  cap_notified_period TEXT,
  next_fee_at TEXT,
  last_synced_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  sim_id INTEGER REFERENCES sims(id),
  type TEXT NOT NULL,              -- topup | activation | data | voice | monthly | adjustment
  amount_micros INTEGER NOT NULL,  -- signed, from the customer's point of view
  cost_micros INTEGER NOT NULL DEFAULT 0,   -- what this item cost us upstream
  balance_after_micros INTEGER NOT NULL,
  quantity REAL,
  unit TEXT,
  description TEXT,
  ref TEXT UNIQUE,                 -- idempotency key
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_user ON ledger(user_id, id);
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY,
  sim_id INTEGER NOT NULL REFERENCES sims(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  telnyx_id TEXT NOT NULL UNIQUE,
  direction TEXT,
  from_number TEXT,
  to_number TEXT,
  started_at TEXT,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  billed_min INTEGER NOT NULL DEFAULT 0,
  charge_micros INTEGER NOT NULL DEFAULT 0,
  cost_micros INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS calls_sim ON calls(sim_id, started_at);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,              -- provision | suspend | resume
  order_id INTEGER,
  sim_id INTEGER,
  step TEXT NOT NULL,
  status TEXT NOT NULL,            -- queued | running | failed | done | cancelled
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  run_after TEXT NOT NULL,
  step_started_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS emails (
  id INTEGER PRIMARY KEY,
  to_email TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  html TEXT NOT NULL,
  status TEXT NOT NULL,            -- sent | logged | failed
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mock_telnyx (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (kind, id));
`);

export const now = () => new Date().toISOString();
export const inSeconds = (s) => new Date(Date.now() + s * 1000).toISOString();
export const randomToken = (bytes = 24) => randomBytes(bytes).toString('base64url');

const one = (sql, ...args) => db.prepare(sql).get(...args);
const all = (sql, ...args) => db.prepare(sql).all(...args);
const run = (sql, ...args) => db.prepare(sql).run(...args);
export const q = { one, all, run };

// Synchronous transaction. Never await inside fn.
let depth = 0;
export function tx(fn) {
  if (depth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  depth++;
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    depth--;
  }
}

// ---- Settings ---------------------------------------------------------------
// Everything marked [待决定] in the spec lives here and is editable in /admin/settings.
// Money values are micro-dollars.
export const SETTING_DEFAULTS = {
  activation_fee: 5_000_000,        // one-time fee per eSIM
  topup_options: '10,20,50',        // dollar amounts offered at checkout / top-up
  min_topup: 5_000_000,
  data_price_per_mb: 100_000,       // $0.10 / MB
  data_cost_per_mb: 78_000,         // Telnyx US data rate observed on the account: $0.078 / MB
  voice_price_per_min: 30_000,      // $0.03 / min, inbound and outbound
  voice_cost_per_min: 10_000,       // fallback when a CDR carries no cost
  monthly_fee: 0,                   // optional recurring line fee charged to the customer
  sim_monthly_cost: 0,              // our recurring upstream cost per SIM (for margin)
  sim_purchase_cost: 0,             // our one-time upstream cost per eSIM (for margin)
  data_limit_mb: 100,               // hard cap per billing cycle
  low_balance_threshold: 2_000_000,
  suspend_threshold: 0,             // suspend when balance <= this
  usage_sync_interval_sec: 300,
};

export function setting(key) {
  const row = one('SELECT value FROM settings WHERE key = ?', key);
  const def = SETTING_DEFAULTS[key];
  if (!row) return def;
  return typeof def === 'number' ? Number(row.value) : row.value;
}

export function setSetting(key, value) {
  run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));
}

// Persistent random secret (used to sign the admin cookie).
export function secret() {
  let row = one("SELECT value FROM settings WHERE key = '_secret'");
  if (!row) {
    setSetting('_secret', randomToken(32));
    row = one("SELECT value FROM settings WHERE key = '_secret'");
  }
  return row.value;
}

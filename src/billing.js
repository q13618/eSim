// Prepaid wallet: ledger postings, metered usage sync, and the
// suspend-on-empty / resume-on-top-up rules.
import { q, tx, now, setting } from './db.js';
import { telnyx } from './telnyx/index.js';
import { enqueueJob, cancelJobs } from './jobs.js';
import { sendLowBalance, sendDataCap } from './mailer.js';

const CHARGE_TYPES = ['activation', 'data', 'voice', 'monthly'];
export { CHARGE_TYPES };

// Post one ledger entry and move the user's balance. Returns null when `ref`
// was already posted (idempotent replays), otherwise the new balance.
export function post({ userId, simId = null, type, amount, cost = 0, quantity = null, unit = null, description = '', ref = null }) {
  return tx(() => {
    if (ref && q.one('SELECT 1 FROM ledger WHERE ref = ?', ref)) return null;
    const user = q.one('SELECT balance_micros FROM users WHERE id = ?', userId);
    const balance = user.balance_micros + amount;
    q.run('UPDATE users SET balance_micros = ? WHERE id = ?', balance, userId);
    q.run(`INSERT INTO ledger (user_id, sim_id, type, amount_micros, cost_micros, balance_after_micros, quantity, unit, description, ref, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      userId, simId, type, amount, cost, balance, quantity, unit, description, ref, now());
    return balance;
  });
}

// Apply the balance rules for one user. Call after any posting.
export async function enforceBalance(userId) {
  const user = q.one('SELECT * FROM users WHERE id = ?', userId);
  const suspendAt = setting('suspend_threshold');
  const lowAt = setting('low_balance_threshold');

  if (user.balance_micros <= suspendAt) {
    const sims = q.all("SELECT * FROM sims WHERE user_id = ? AND status IN ('active', 'data_capped')", userId);
    for (const sim of sims) {
      q.run("UPDATE sims SET status = 'suspended' WHERE id = ?", sim.id);
      cancelJobs('resume', sim.id);
      enqueueJob({ type: 'suspend', simId: sim.id, step: 'run' });
    }
    if (sims.length) {
      q.run('UPDATE users SET low_balance_notified = 1 WHERE id = ?', userId);
      await sendLowBalance({ email: user.email, balanceMicros: user.balance_micros, suspended: true });
    }
    return;
  }

  // Balance is positive again: bring suspended lines back.
  for (const sim of q.all("SELECT * FROM sims WHERE user_id = ? AND status = 'suspended'", userId)) {
    cancelJobs('suspend', sim.id);
    enqueueJob({ type: 'resume', simId: sim.id, step: 'run' });
  }

  if (user.balance_micros < lowAt) {
    const hasLine = q.one("SELECT 1 FROM sims WHERE user_id = ? AND status IN ('active', 'data_capped')", userId);
    if (hasLine && !user.low_balance_notified) {
      q.run('UPDATE users SET low_balance_notified = 1 WHERE id = ?', userId);
      await sendLowBalance({ email: user.email, balanceMicros: user.balance_micros, suspended: false });
    }
  } else if (user.low_balance_notified) {
    q.run('UPDATE users SET low_balance_notified = 0 WHERE id = ?', userId);
  }
}

const e164 = (n) => (n ? '+' + String(n).replace(/\D/g, '') : '');
const cycleKey = () => new Date().toISOString().slice(0, 7);

// Data: Telnyx reports cumulative MB for the current billing cycle. We charge
// the part not yet billed. Sub-0.01 MB remainders wait for the next sync.
async function syncSimData(sim) {
  const remote = await telnyx.getSim(sim.telnyx_sim_id);
  let billed = sim.billed_data_mb;
  if (remote.consumedMb < sim.period_data_mb - 1e-9) billed = 0; // new billing cycle upstream
  const delta = remote.consumedMb - billed;

  if (delta >= 0.01) {
    const amount = Math.round(delta * setting('data_price_per_mb'));
    const cost = Math.round(delta * setting('data_cost_per_mb'));
    tx(() => {
      post({
        userId: sim.user_id, simId: sim.id, type: 'data', amount: -amount, cost,
        quantity: Number(delta.toFixed(4)), unit: 'MB', description: `Data ${delta.toFixed(2)} MB`,
      });
      q.run('UPDATE sims SET billed_data_mb = ? WHERE id = ?', remote.consumedMb, sim.id);
    });
  } else if (billed !== sim.billed_data_mb) {
    q.run('UPDATE sims SET billed_data_mb = ? WHERE id = ?', billed, sim.id);
  }

  // Mirror upstream state. A suspended line stays suspended locally.
  let status = sim.status;
  if (status !== 'suspended') {
    if (remote.status === 'data_limit_exceeded') status = 'data_capped';
    else if (status === 'data_capped' && remote.status === 'enabled') status = 'active';
  }
  q.run(`UPDATE sims SET period_data_mb = ?, telnyx_status = ?, install_status = ?, status = ?, last_synced_at = ?,
         phone_number = COALESCE(phone_number, ?) WHERE id = ?`,
    remote.consumedMb, remote.status, remote.installStatus, status, now(), remote.msisdn, sim.id);

  if (remote.status === 'data_limit_exceeded' && sim.cap_notified_period !== cycleKey()) {
    q.run('UPDATE sims SET cap_notified_period = ? WHERE id = ?', cycleKey(), sim.id);
    const user = q.one('SELECT email FROM users WHERE id = ?', sim.user_id);
    await sendDataCap({ email: user.email, sim, limitMb: sim.data_limit_mb ?? setting('data_limit_mb') });
  }
}

// Voice: one CDR per call, billed in whole minutes, deduped on the Telnyx record id.
async function syncVoice() {
  const records = await telnyx.listVoiceRecords({});
  const byNumber = new Map(
    q.all('SELECT * FROM sims WHERE phone_number IS NOT NULL').map((s) => [e164(s.phone_number), s]));
  const touched = new Set();
  for (const r of records) {
    if (q.one('SELECT 1 FROM calls WHERE telnyx_id = ?', r.id)) continue;
    const sim = byNumber.get(e164(r.direction === 'inbound' ? r.to : r.from)) || byNumber.get(e164(r.from)) || byNumber.get(e164(r.to));
    if (!sim) continue;
    const minutes = Math.ceil((r.billedSec || 0) / 60);
    const charge = minutes * setting('voice_price_per_min');
    const cost = r.cost != null ? Math.round(r.cost * 1_000_000) : minutes * setting('voice_cost_per_min');
    tx(() => {
      q.run(`INSERT INTO calls (sim_id, user_id, telnyx_id, direction, from_number, to_number, started_at, duration_sec, billed_min, charge_micros, cost_micros)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sim.id, sim.user_id, r.id, r.direction, e164(r.from), e164(r.to), r.startedAt, r.durationSec, minutes, charge, cost);
      if (minutes > 0) {
        const other = r.direction === 'inbound' ? e164(r.from) : e164(r.to);
        post({
          userId: sim.user_id, simId: sim.id, type: 'voice', amount: -charge, cost,
          quantity: minutes, unit: 'min', description: `${r.direction === 'inbound' ? 'Call from' : 'Call to'} ${other}`,
          ref: `call:${r.id}`,
        });
      }
    });
    touched.add(sim.user_id);
  }
  return touched;
}

// Optional recurring line fee (off by default) and upstream monthly cost.
function chargeMonthly(sim) {
  const fee = setting('monthly_fee');
  const cost = setting('sim_monthly_cost');
  if (!sim.next_fee_at || sim.next_fee_at > now()) return false;
  const next = new Date(sim.next_fee_at);
  next.setUTCMonth(next.getUTCMonth() + 1);
  tx(() => {
    if (fee > 0 || cost > 0) {
      post({
        userId: sim.user_id, simId: sim.id, type: 'monthly', amount: -fee, cost,
        description: 'Monthly line fee', ref: `monthly:${sim.id}:${sim.next_fee_at}`,
      });
    }
    q.run('UPDATE sims SET next_fee_at = ? WHERE id = ?', next.toISOString(), sim.id);
  });
  return true;
}

let syncing = false;
// One full metering pass. Errors on one SIM never block the others.
export async function syncUsage() {
  if (syncing) return { skipped: true };
  syncing = true;
  const errors = [];
  const users = new Set();
  try {
    const sims = q.all("SELECT * FROM sims WHERE telnyx_sim_id IS NOT NULL AND status IN ('active', 'data_capped', 'suspended')");
    for (const sim of sims) {
      try {
        await syncSimData(sim);
        if (sim.status !== 'suspended') chargeMonthly(sim);
        users.add(sim.user_id);
      } catch (err) {
        errors.push(`SIM ${sim.id}: ${err.message}`);
      }
    }
    try {
      for (const id of await syncVoice()) users.add(id);
    } catch (err) {
      errors.push(`Voice CDRs: ${err.message}`);
    }
    for (const id of users) await enforceBalance(id);
    return { sims: sims.length, errors };
  } finally {
    syncing = false;
  }
}

// Revenue / cost / margin over usage and fees (top-ups are deferred revenue, not revenue).
export function marginReport() {
  const rows = q.all(`SELECT type, COUNT(*) n, -SUM(amount_micros) revenue, SUM(cost_micros) cost
                      FROM ledger WHERE type IN ('activation','data','voice','monthly') GROUP BY type`);
  const by = Object.fromEntries(rows.map((r) => [r.type, r]));
  const lines = CHARGE_TYPES.map((type) => {
    const r = by[type] || { n: 0, revenue: 0, cost: 0 };
    return { type, n: r.n, revenue: r.revenue || 0, cost: r.cost || 0, margin: (r.revenue || 0) - (r.cost || 0) };
  });
  const total = lines.reduce((a, l) => ({ revenue: a.revenue + l.revenue, cost: a.cost + l.cost, margin: a.margin + l.margin }), { revenue: 0, cost: 0, margin: 0 });
  const topups = q.one("SELECT COALESCE(SUM(amount_micros), 0) v FROM ledger WHERE type = 'topup'").v;
  const liability = q.one('SELECT COALESCE(SUM(balance_micros), 0) v FROM users').v;
  return { lines, total, topups, liability };
}

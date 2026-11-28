// Durable job queue. Each job is a small state machine whose current step is
// stored in the database, so a crash or an upstream error resumes from the
// step that failed instead of starting over. Failed jobs can be retried from
// the admin panel.
import { q, tx, now, inSeconds, setting } from './db.js';
import { telnyx } from './telnyx/index.js';
import { sendOrderReady } from './mailer.js';

const MAX_ATTEMPTS = 6;
const NUMBER_TIMEOUT_SEC = 20 * 60;

export function enqueueJob({ type, orderId = null, simId = null, step }) {
  const existing = q.one("SELECT id FROM jobs WHERE type = ? AND COALESCE(sim_id, -1) = COALESCE(?, -1) AND COALESCE(order_id, -1) = COALESCE(?, -1) AND status IN ('queued', 'running')",
    type, simId, orderId);
  if (existing) return existing.id;
  const t = now();
  return q.run(`INSERT INTO jobs (type, order_id, sim_id, step, status, run_after, step_started_at, created_at, updated_at)
                VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)`, type, orderId, simId, step, t, t, t, t).lastInsertRowid;
}

export function cancelJobs(type, simId) {
  q.run("UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE type = ? AND sim_id = ? AND status = 'queued'", now(), type, simId);
}

export function retryJob(id) {
  const job = q.one('SELECT * FROM jobs WHERE id = ?', id);
  if (!job || job.status !== 'failed') return false;
  const t = now();
  tx(() => {
    q.run("UPDATE jobs SET status = 'queued', attempts = 0, last_error = NULL, run_after = ?, step_started_at = ?, updated_at = ? WHERE id = ?", t, t, t, id);
    if (job.type === 'provision') {
      q.run("UPDATE orders SET status = 'provisioning' WHERE id = ? AND status = 'failed'", job.order_id);
      q.run("UPDATE sims SET status = 'provisioning' WHERE id = ? AND status = 'failed'", job.sim_id);
    }
  });
  return true;
}

const getSim = (id) => q.one('SELECT * FROM sims WHERE id = ?', id);

// Step handlers return { next: 'step' }, { wait: seconds } or { done: true }.
// Every step is safe to run twice.
const handlers = {
  provision: {
    // 1. Buy the eSIM. The order tag lets us find a SIM bought by a run that
    //    crashed before it could record the id, so we never buy twice.
    async purchase(job) {
      const sim = getSim(job.sim_id);
      if (!sim.telnyx_sim_id) {
        const tag = `nyquiste-order-${job.order_id}`;
        const bought = (await telnyx.findSimByTag(tag)) || (await telnyx.purchaseEsim({ tags: [tag] }));
        q.run('UPDATE sims SET telnyx_sim_id = ?, iccid = ?, telnyx_status = ? WHERE id = ?', bought.id, bought.iccid, bought.status, sim.id);
      }
      return { next: 'data_limit' };
    },
    // 2. Hard data cap, before the customer can install anything.
    async data_limit(job) {
      const sim = getSim(job.sim_id);
      const mb = setting('data_limit_mb');
      await telnyx.setDataLimit(sim.telnyx_sim_id, mb);
      q.run('UPDATE sims SET data_limit_mb = ? WHERE id = ?', mb, sim.id);
      return { next: 'activation_code' };
    },
    // 3. Activation code (the QR payload).
    async activation_code(job) {
      const sim = getSim(job.sim_id);
      if (!sim.activation_code) {
        const code = await telnyx.getActivationCode(sim.telnyx_sim_id);
        q.run('UPDATE sims SET activation_code = ? WHERE id = ?', code, sim.id);
      }
      return { next: 'enable_voice' };
    },
    // 4. Voice. Upstream this is an asynchronous SIM card action.
    async enable_voice(job) {
      const sim = getSim(job.sim_id);
      const remote = await telnyx.getSim(sim.telnyx_sim_id);
      if (!remote.voiceEnabled) await telnyx.enableVoice(sim.telnyx_sim_id);
      return { next: 'await_number' };
    },
    // 5. Wait for voice to come up and the number to be assigned.
    async await_number(job) {
      const sim = getSim(job.sim_id);
      const remote = await telnyx.getSim(sim.telnyx_sim_id);
      const number = remote.msisdn || (remote.voiceEnabled ? await telnyx.findNumberForSim(sim.telnyx_sim_id) : null);
      if (remote.voiceEnabled && number) {
        q.run('UPDATE sims SET phone_number = ?, telnyx_status = ? WHERE id = ?', number, remote.status, sim.id);
        return { next: 'notify' };
      }
      if (Date.now() - Date.parse(job.step_started_at) > NUMBER_TIMEOUT_SEC * 1000) {
        throw new Error('Timed out waiting for Telnyx to enable voice and assign a number');
      }
      return { wait: telnyx.mode === 'mock' ? 1 : 10 };
    },
    // 6. Go live and email the customer.
    async notify(job) {
      const next = new Date();
      next.setUTCMonth(next.getUTCMonth() + 1);
      const fresh = tx(() => {
        const sim = getSim(job.sim_id);
        if (sim.status !== 'provisioning') return false;
        q.run("UPDATE sims SET status = 'active', next_fee_at = ? WHERE id = ?", next.toISOString(), sim.id);
        q.run("UPDATE orders SET status = 'active' WHERE id = ?", job.order_id);
        return true;
      });
      if (fresh) {
        const order = q.one('SELECT * FROM orders WHERE id = ?', job.order_id);
        const user = q.one('SELECT email FROM users WHERE id = ?', order.user_id);
        await sendOrderReady({ email: user.email, order, sim: getSim(job.sim_id) });
      }
      return { done: true };
    },
  },

  // Balance ran out. Re-check at run time: a top-up may have landed meanwhile.
  suspend: {
    async run(job) {
      const sim = getSim(job.sim_id);
      const user = q.one('SELECT balance_micros FROM users WHERE id = ?', sim.user_id);
      if (sim.status !== 'suspended' || user.balance_micros > setting('suspend_threshold')) return { done: true };
      const remote = await telnyx.getSim(sim.telnyx_sim_id);
      if (!['disabled', 'disabling'].includes(remote.status)) await telnyx.disableSim(sim.telnyx_sim_id);
      q.run("UPDATE sims SET telnyx_status = 'disabled' WHERE id = ?", sim.id);
      return { done: true };
    },
  },

  resume: {
    async run(job) {
      const sim = getSim(job.sim_id);
      const user = q.one('SELECT balance_micros FROM users WHERE id = ?', sim.user_id);
      if (sim.status !== 'suspended' || user.balance_micros <= setting('suspend_threshold')) return { done: true };
      // A suspend that was cancelled before it ran leaves the SIM enabled upstream.
      const remote = await telnyx.getSim(sim.telnyx_sim_id);
      if (['disabled', 'disabling'].includes(remote.status)) await telnyx.enableSim(sim.telnyx_sim_id);
      q.run("UPDATE sims SET status = 'active', telnyx_status = 'enabled' WHERE id = ?", sim.id);
      return { done: true };
    },
  },
};

async function runJob(job) {
  const t = () => now();
  try {
    const handler = handlers[job.type]?.[job.step];
    if (!handler) throw new Error(`Unknown step ${job.type}/${job.step}`);
    const result = await handler(job);
    if (result.done) {
      q.run("UPDATE jobs SET status = 'done', last_error = NULL, updated_at = ? WHERE id = ?", t(), job.id);
    } else if (result.next) {
      q.run("UPDATE jobs SET status = 'queued', step = ?, attempts = 0, last_error = NULL, run_after = ?, step_started_at = ?, updated_at = ? WHERE id = ?",
        result.next, t(), t(), t(), job.id);
    } else {
      q.run("UPDATE jobs SET status = 'queued', run_after = ?, updated_at = ? WHERE id = ?", inSeconds(result.wait), t(), job.id);
    }
  } catch (err) {
    const attempts = job.attempts + 1;
    const message = String(err?.message || err).slice(0, 1000);
    if (attempts >= MAX_ATTEMPTS) {
      tx(() => {
        q.run("UPDATE jobs SET status = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?", attempts, message, t(), job.id);
        if (job.type === 'provision') {
          q.run("UPDATE orders SET status = 'failed' WHERE id = ?", job.order_id);
          q.run("UPDATE sims SET status = 'failed' WHERE id = ? AND status = 'provisioning'", job.sim_id);
        }
      });
      console.error(`[jobs] #${job.id} ${job.type}/${job.step} failed permanently: ${message}`);
    } else {
      const delay = telnyx.mode === 'mock' ? 0 : Math.min(300, 5 * 2 ** attempts);
      q.run("UPDATE jobs SET status = 'queued', attempts = ?, last_error = ?, run_after = ?, updated_at = ? WHERE id = ?",
        attempts, message, inSeconds(delay), t(), job.id);
    }
  }
}

let draining = false;
// Run every due job once. Returns how many ran.
export async function runDueJobs() {
  if (draining) return 0;
  draining = true;
  try {
    const due = q.all("SELECT * FROM jobs WHERE status = 'queued' AND run_after <= ? ORDER BY id LIMIT 20", now());
    for (const job of due) {
      q.run("UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ?", now(), job.id);
      await runJob(job);
    }
    return due.length;
  } finally {
    draining = false;
  }
}

// Jobs left 'running' by a crash go back to the queue.
export function recoverJobs() {
  q.run("UPDATE jobs SET status = 'queued', run_after = ? WHERE status = 'running'", now());
}

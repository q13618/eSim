// End-to-end tests against the built-in Telnyx simulator and mock payments.
process.env.DATABASE_PATH = ':memory:';
process.env.TELNYX_API_KEY = '';
process.env.STRIPE_SECRET_KEY = '';
process.env.RESEND_API_KEY = '';

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { q, now, randomToken, setting } = await import('../src/db.js');
const { findOrCreateUser } = await import('../src/auth.js');
const { createPayment, markPaid } = await import('../src/payments.js');
const { runDueJobs, retryJob } = await import('../src/jobs.js');
const { syncUsage, post, enforceBalance, marginReport } = await import('../src/billing.js');
const { mock } = await import('../src/telnyx/index.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function drain() {
  for (let i = 0; i < 100; i++) {
    await runDueJobs();
    if (!q.one("SELECT 1 FROM jobs WHERE status IN ('queued', 'running')")) return;
    await sleep(100);
  }
  throw new Error('jobs did not settle');
}

async function buy(email, topup = 10) {
  const user = findOrCreateUser(email);
  const fee = setting('activation_fee');
  const orderId = q.run(`INSERT INTO orders (token, user_id, status, activation_fee_micros, topup_micros, total_micros, created_at)
                         VALUES (?, ?, 'pending_payment', ?, ?, ?, ?)`, randomToken(), user.id, fee, topup * 1e6, fee + topup * 1e6, now()).lastInsertRowid;
  const pay = await createPayment({ userId: user.id, email, kind: 'order', orderId, amountMicros: fee + topup * 1e6, description: 'test' });
  return { user, orderId, paymentId: pay.id };
}

const balance = (userId) => q.one('SELECT balance_micros FROM users WHERE id = ?', userId).balance_micros;
const simOf = (orderId) => q.one('SELECT * FROM sims WHERE order_id = ?', orderId);
const mockSim = (id) => JSON.parse(q.one("SELECT data FROM mock_telnyx WHERE kind = 'sim' AND id = ?", id).data);
const emails = (to, kind) => q.all('SELECT * FROM emails WHERE to_email = ? AND kind = ?', to, kind);

test('payment provisions an eSIM end to end', async () => {
  const { user, orderId, paymentId } = await buy('a@example.com', 10);
  assert.equal(q.one('SELECT status FROM orders WHERE id = ?', orderId).status, 'pending_payment');

  await markPaid(paymentId, 'mock');
  await markPaid(paymentId, 'mock'); // webhook + return URL both firing
  assert.equal(balance(user.id), 10_000_000, 'activation fee deducted exactly once');
  assert.equal(q.all('SELECT * FROM sims WHERE order_id = ?', orderId).length, 1);

  await drain();
  const sim = simOf(orderId);
  assert.equal(sim.status, 'active');
  assert.match(sim.activation_code, /^LPA:1\$/);
  assert.match(sim.phone_number, /^\+1\d{10}$/);
  assert.equal(sim.data_limit_mb, 100);
  assert.equal(mockSim(sim.telnyx_sim_id).dataLimitMb, 100, 'cap set upstream');
  assert.equal(mockSim(sim.telnyx_sim_id).voiceEnabled, true);
  assert.equal(q.one('SELECT status FROM orders WHERE id = ?', orderId).status, 'active');
  assert.equal(emails('a@example.com', 'order_ready').length, 1);
});

test('a failed provisioning job can be retried without buying twice', async () => {
  const { orderId, paymentId } = await buy('b@example.com');
  const before = q.one("SELECT COUNT(*) n FROM mock_telnyx WHERE kind = 'sim'").n;

  // Purchase succeeds (findSimByTag + purchase do not hit _maybeFail until setDataLimit).
  await markPaid(paymentId, 'mock');
  await runDueJobs(); // purchase
  mock.failNext = 100;
  await drain();
  const job = q.one("SELECT * FROM jobs WHERE order_id = ? AND type = 'provision'", orderId);
  assert.equal(job.status, 'failed');
  assert.equal(job.step, 'data_limit');
  assert.equal(q.one('SELECT status FROM orders WHERE id = ?', orderId).status, 'failed');

  mock.failNext = 0;
  assert.equal(retryJob(job.id), true);
  await drain();
  assert.equal(simOf(orderId).status, 'active');
  assert.equal(q.one("SELECT COUNT(*) n FROM mock_telnyx WHERE kind = 'sim'").n, before + 1, 'exactly one eSIM bought');
});

test('usage is metered once and charged at the configured rates', async () => {
  const { user, orderId, paymentId } = await buy('c@example.com', 20);
  await markPaid(paymentId, 'mock');
  await drain();
  const sim = simOf(orderId);

  mock.simulateData(sim.telnyx_sim_id, 10);
  mock.simulateCall(sim.telnyx_sim_id, 130, 'outbound'); // 3 billed minutes
  await syncUsage();
  await syncUsage(); // replay must not double-charge
  const expected = 20_000_000 - 10 * setting('data_price_per_mb') - 3 * setting('voice_price_per_min');
  assert.equal(balance(user.id), expected);
  assert.equal(q.all('SELECT * FROM calls WHERE sim_id = ?', sim.id).length, 1);
  assert.equal(q.one('SELECT billed_min FROM calls WHERE sim_id = ?', sim.id).billed_min, 3);

  const m = marginReport();
  const data = m.lines.find((l) => l.type === 'data');
  assert.ok(data.revenue >= 1_000_000 && data.cost >= 780_000);
});

test('the data cap is mirrored and notified once per cycle', async () => {
  const { orderId, paymentId } = await buy('d@example.com', 50);
  await markPaid(paymentId, 'mock');
  await drain();
  const sim = simOf(orderId);

  mock.simulateData(sim.telnyx_sim_id, 250);
  await syncUsage();
  await syncUsage();
  const after = simOf(orderId);
  assert.equal(after.status, 'data_capped');
  assert.equal(after.period_data_mb, 100, 'usage cannot exceed the cap');
  assert.equal(emails('d@example.com', 'data_cap').length, 1);

  mock.simulateNewCycle(sim.telnyx_sim_id);
  await syncUsage();
  assert.equal(simOf(orderId).status, 'active');
  mock.simulateData(sim.telnyx_sim_id, 5);
  await syncUsage();
  assert.equal(q.one("SELECT COALESCE(SUM(quantity), 0) v FROM ledger WHERE sim_id = ? AND type = 'data'", sim.id).v, 105);
});

test('an empty balance suspends the line and a top-up resumes it', async () => {
  const { user, orderId, paymentId } = await buy('e@example.com', 10);
  await markPaid(paymentId, 'mock');
  await drain();
  const sim = simOf(orderId);

  // Leave $2.50: the next 10 MB ($1.00) triggers the low-balance warning.
  post({ userId: user.id, type: 'adjustment', amount: -7_500_000, description: 'test' });
  mock.simulateData(sim.telnyx_sim_id, 10);
  await syncUsage();
  assert.equal(emails('e@example.com', 'low_balance').length, 1);
  assert.equal(simOf(orderId).status, 'active');

  mock.simulateData(sim.telnyx_sim_id, 20); // $2.00 more → below zero
  await syncUsage();
  await drain();
  assert.ok(balance(user.id) <= 0);
  assert.equal(simOf(orderId).status, 'suspended');
  assert.equal(mockSim(sim.telnyx_sim_id).status, 'disabled');
  assert.equal(emails('e@example.com', 'suspended').length, 1);
  assert.equal(mock.simulateData(sim.telnyx_sim_id, 1).ok, false, 'a disabled SIM cannot use data');

  const topup = await createPayment({ userId: user.id, email: user.email, kind: 'topup', amountMicros: 10_000_000, description: 'test' });
  await markPaid(topup.id, 'mock');
  await drain();
  assert.equal(simOf(orderId).status, 'active');
  assert.equal(mockSim(sim.telnyx_sim_id).status, 'enabled');
  assert.equal(q.one('SELECT low_balance_notified FROM users WHERE id = ?', user.id).low_balance_notified, 0);

  await enforceBalance(user.id);
  assert.equal(q.one("SELECT COUNT(*) n FROM jobs WHERE type = 'resume' AND sim_id = ?", sim.id).n, 1, 'no redundant resume jobs');
});

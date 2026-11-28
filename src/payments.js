// Payments: Stripe Checkout when STRIPE_SECRET_KEY is set, otherwise a local
// mock payment page. Either way the money lands through markPaid(), which is
// idempotent (webhook and return-URL can both fire for the same payment).
import Stripe from 'stripe';
import { config } from './config.js';
import { q, tx, now, randomToken, setting } from './db.js';
import { post, enforceBalance } from './billing.js';
import { enqueueJob } from './jobs.js';

export const stripe = config.stripeKey ? new Stripe(config.stripeKey) : null;

export async function createPayment({ userId, email, kind, orderId = null, amountMicros, description }) {
  const token = randomToken();
  const id = q.run(`INSERT INTO payments (token, user_id, kind, order_id, amount_micros, provider, status, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
    token, userId, kind, orderId, amountMicros, stripe ? 'stripe' : 'mock', now()).lastInsertRowid;

  if (!stripe) return { id, url: `/mock-pay/${token}` };

  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    customer_email: email,
    client_reference_id: String(id),
    metadata: { payment_id: String(id) },
    line_items: [{
      quantity: 1,
      price_data: { currency: 'usd', unit_amount: Math.round(amountMicros / 10_000), product_data: { name: description } },
    }],
    success_url: `${config.baseUrl}/pay/return?p=${token}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${config.baseUrl}/pay/cancelled?p=${token}`,
  });
  q.run('UPDATE payments SET provider_ref = ? WHERE id = ?', session.id, id);
  return { id, url: session.url };
}

// Credit the wallet and, for an order, kick off provisioning. Safe to call twice.
export async function markPaid(paymentId, providerRef = null) {
  const payment = tx(() => {
    const p = q.one('SELECT * FROM payments WHERE id = ?', paymentId);
    if (!p || p.status === 'paid') return null;
    q.run("UPDATE payments SET status = 'paid', paid_at = ?, provider_ref = COALESCE(?, provider_ref) WHERE id = ?", now(), providerRef, p.id);
    post({ userId: p.user_id, type: 'topup', amount: p.amount_micros, description: p.kind === 'order' ? 'Payment (new eSIM)' : 'Top-up', ref: `payment:${p.id}` });

    if (p.kind === 'order') {
      const order = q.one('SELECT * FROM orders WHERE id = ?', p.order_id);
      q.run("UPDATE orders SET status = 'provisioning', paid_at = ? WHERE id = ?", now(), order.id);
      const simId = q.run("INSERT INTO sims (user_id, order_id, status, created_at) VALUES (?, ?, 'provisioning', ?)",
        order.user_id, order.id, now()).lastInsertRowid;
      post({
        userId: p.user_id, simId, type: 'activation', amount: -order.activation_fee_micros,
        cost: setting('sim_purchase_cost'),
        description: 'eSIM activation fee', ref: `order:${order.id}:activation`,
      });
      enqueueJob({ type: 'provision', orderId: order.id, simId, step: 'purchase' });
    }
    return p;
  });
  if (payment) await enforceBalance(payment.user_id);
  return payment;
}

// Called from the Stripe return URL as a fallback for a missing/late webhook.
export async function confirmStripeSession(payment, sessionId) {
  if (!stripe || payment.status === 'paid') return;
  if (payment.provider_ref && payment.provider_ref !== sessionId) return;
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (session.payment_status === 'paid' && session.metadata?.payment_id === String(payment.id)) {
    await markPaid(payment.id, session.id);
  }
}

export async function handleStripeWebhook(rawBody, signature) {
  const event = stripe.webhooks.constructEvent(rawBody, signature, config.stripeWebhookSecret);
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    const session = event.data.object;
    const paymentId = Number(session.metadata?.payment_id);
    if (paymentId && session.payment_status === 'paid') await markPaid(paymentId, session.id);
  }
}

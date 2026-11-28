// Storefront: purchase page, checkout, payment return, order page, sign-in.
import { Router } from 'express';
import { config, modes } from '../config.js';
import { q, tx, now, randomToken, setting } from '../db.js';
import { toMicros } from '../money.js';
import { createPayment, markPaid, confirmStripeSession } from '../payments.js';
import { normalizeEmail, isEmail, findOrCreateUser, createLoginLink, consumeLoginToken, startSession, endSession } from '../auth.js';
import { sendLoginLink } from '../mailer.js';
import { layout, tr, esc, money, phone, badge, qrSvg, qrPng, limits, installGuide, usageBar } from '../views/ui.js';

export const router = Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export const topupOptions = () =>
  String(setting('topup_options')).split(',').map((s) => Number(s.trim())).filter((n) => n > 0);

function rates(t) {
  const monthly = setting('monthly_fee');
  return `<div class="rates">
  <div><span>${t('开通费（一次性）', 'Activation (one-time)')}</span><b>${money(setting('activation_fee'))}</b></div>
  <div><span>${t('数据', 'Data')}</span><b>${money(setting('data_price_per_mb'))}<small> / MB</small></b></div>
  <div><span>${t('通话（拨打与接听）', 'Calls (in & out)')}</span><b>${money(setting('voice_price_per_min'))}<small> / ${t('分钟', 'min')}</small></b></div>
  ${monthly > 0 ? `<div><span>${t('月费', 'Monthly fee')}</span><b>${money(monthly)}<small> / ${t('月', 'mo')}</small></b></div>` : ''}
</div>`;
}

function homePage(req, { error = '', email = '', topup } = {}) {
  const t = tr(req);
  const options = topupOptions();
  const chosen = topup || options[1] || options[0];
  const fee = setting('activation_fee');
  const limitMb = setting('data_limit_mb');
  return layout(req, {
    title: t('美国号码 eSIM', 'US number eSIM'),
    body: `
<section class="hero">
  <h1>${t('美国号码 eSIM', 'A US number on your phone')}</h1>
  <p class="lead">${t('一个美国手机号，含通话和数据。按量付费，没有套餐，没有合约。扫码即装，几分钟内开通。',
    'One US mobile number with calls and data. Pay only for what you use — no plan, no contract. Scan a QR code and you are live in minutes.')}</p>
</section>

<section class="grid2">
  <div>
    <div class="card">
      <h2>${t('资费', 'Rates')}</h2>
      ${rates(t)}
      <p class="hint">${t('通话按分钟计费，不足一分钟按一分钟计。数据按实际用量计费。', 'Calls are billed per started minute. Data is billed for what you actually use.')}</p>
    </div>
    <div class="card">
      <h2>${t('购买前请了解', 'Know before you buy')}</h2>
      ${limits(t, limitMb)}
      <p class="hint">${t('需要支持 eSIM 且未锁网的手机。', 'Requires an unlocked, eSIM-capable phone.')}</p>
    </div>
  </div>

  <form class="card buy" method="post" action="/checkout">
    <h2>${t('购买', 'Buy')}</h2>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <label for="email">${t('邮箱（用于接收二维码和登录）', 'Email (for your QR code and sign-in)')}</label>
    <input id="email" name="email" type="email" required autocomplete="email" value="${esc(email)}" placeholder="you@example.com">

    <fieldset>
      <legend>${t('首次充值', 'Starting balance')}</legend>
      <div class="choices">
        ${options.map((n) => `<label class="choice"><input type="radio" name="topup" value="${n}" ${n === chosen ? 'checked' : ''}><span>$${n}</span></label>`).join('')}
      </div>
    </fieldset>

    <dl class="sum">
      <dt>${t('开通费', 'Activation fee')}</dt><dd>${money(fee)}</dd>
      <dt>${t('首次充值（进入余额）', 'Starting balance')}</dt><dd>${t('所选金额', 'Your choice')}</dd>
    </dl>

    <label class="check"><input type="checkbox" name="agree" value="1" required>
      <span>${t(`我已了解：不支持短信、号码不可自选、通话仅限美国、每周期数据上限 ${limitMb} MB。`,
        `I understand: no SMS, the number is assigned, US calling only, and a ${limitMb} MB data cap per cycle.`)}</span></label>
    <button class="btn primary" type="submit">${t('去付款', 'Continue to payment')}</button>
    <p class="hint">${modes.payments === 'stripe' ? t('由 Stripe 安全处理付款。', 'Payments are processed securely by Stripe.') : t('演示模式下不会真实扣款。', 'No real charge is made in demo mode.')}</p>
  </form>
</section>`,
  });
}

router.get('/', (req, res) => res.send(homePage(req)));

router.post('/checkout', wrap(async (req, res) => {
  const t = tr(req);
  const email = normalizeEmail(req.body.email);
  const topup = Number(req.body.topup);
  const fail = (msg) => res.status(400).send(homePage(req, { error: msg, email, topup }));
  if (!isEmail(email)) return fail(t('请输入有效的邮箱。', 'Enter a valid email address.'));
  if (!topupOptions().includes(topup)) return fail(t('请选择首次充值金额。', 'Choose a starting balance.'));
  if (req.body.agree !== '1') return fail(t('请先确认服务限制。', 'Please confirm the service limits first.'));

  const fee = setting('activation_fee');
  const topupMicros = toMicros(topup);
  const { user, orderId } = tx(() => {
    const user = findOrCreateUser(email);
    const orderId = q.run(`INSERT INTO orders (token, user_id, status, activation_fee_micros, topup_micros, total_micros, lang, created_at)
                           VALUES (?, ?, 'pending_payment', ?, ?, ?, ?, ?)`,
      randomToken(), user.id, fee, topupMicros, fee + topupMicros, req.lang, now()).lastInsertRowid;
    return { user, orderId };
  });
  const pay = await createPayment({
    userId: user.id, email, kind: 'order', orderId, amountMicros: fee + topupMicros,
    description: `Nyquiste US eSIM — activation + $${topup} balance`,
  });
  res.redirect(303, pay.url);
}));

// ---- Mock payment page (only when Stripe is not configured) ----
router.get('/mock-pay/:token', (req, res, next) => {
  if (modes.payments !== 'mock') return next();
  const t = tr(req);
  const p = q.one('SELECT * FROM payments WHERE token = ?', req.params.token);
  if (!p) return next();
  if (p.status === 'paid') return res.redirect(`/pay/return?p=${p.token}`);
  res.send(layout(req, {
    title: t('模拟付款', 'Demo payment'),
    body: `<div class="card narrow center">
  <h1>${t('模拟付款', 'Demo payment')}</h1>
  <p class="big">${money(p.amount_micros)}</p>
  <p class="hint">${t('未配置 Stripe，这里用一个按钮代替真实付款。', 'Stripe is not configured, so this button stands in for a real payment.')}</p>
  <form method="post" action="/mock-pay/${esc(p.token)}"><button class="btn primary">${t('确认付款', 'Pay now')}</button></form>
  <p><a href="/pay/cancelled?p=${esc(p.token)}">${t('取消', 'Cancel')}</a></p>
</div>`,
  }));
});

router.post('/mock-pay/:token', wrap(async (req, res, next) => {
  if (modes.payments !== 'mock') return next();
  const p = q.one('SELECT * FROM payments WHERE token = ?', req.params.token);
  if (!p) return next();
  // With a real Telnyx key a mock payment would buy a real eSIM for free,
  // so only a signed-in admin may press the button.
  if (modes.telnyx === 'live' && !req.isAdmin) {
    return res.status(403).send(layout(req, {
      title: 'Forbidden',
      body: `<div class="card narrow"><h1>${tr(req)('需要管理员登录', 'Admin sign-in required')}</h1>
<p>${tr(req)('已连接真实 Telnyx 但未配置 Stripe。为避免免费开通真实 eSIM，模拟付款仅限管理员：请先登录后台，再回到本页。', 'Telnyx is live but Stripe is not configured. To avoid giving away real eSIMs, mock payments are limited to admins: sign in to the admin panel, then come back to this page.')}</p>
<a class="btn" href="/admin/login">/admin/login</a></div>`,
    }));
  }
  await markPaid(p.id, 'mock');
  res.redirect(303, `/pay/return?p=${p.token}`);
}));

function afterPayment(p) {
  if (p.kind === 'order') return `/o/${q.one('SELECT token FROM orders WHERE id = ?', p.order_id).token}`;
  return '/account?paid=1';
}

router.get('/pay/return', wrap(async (req, res, next) => {
  const p = q.one('SELECT * FROM payments WHERE token = ?', String(req.query.p || ''));
  if (!p) return next();
  if (p.status !== 'paid' && req.query.session_id) {
    try { await confirmStripeSession(p, String(req.query.session_id)); } catch (err) { console.error('[stripe] confirm failed:', err.message); }
  }
  res.redirect(303, afterPayment(p));
}));

router.get('/pay/cancelled', (req, res, next) => {
  const p = q.one('SELECT * FROM payments WHERE token = ?', String(req.query.p || ''));
  if (!p) return next();
  res.redirect(303, p.kind === 'order' ? '/' : '/account');
});

// ---- Order page: reachable only with the unguessable order token ----
const STEPS = [
  ['purchase', '购买 eSIM', 'Buying your eSIM'],
  ['data_limit', '设置数据上限', 'Setting the data cap'],
  ['activation_code', '获取激活码', 'Fetching the activation code'],
  ['enable_voice', '开通语音', 'Enabling voice'],
  ['await_number', '分配号码', 'Assigning your number'],
  ['notify', '发送确认邮件', 'Sending your confirmation'],
];

router.get('/o/:token', wrap(async (req, res, next) => {
  const t = tr(req);
  const order = q.one('SELECT * FROM orders WHERE token = ?', req.params.token);
  if (!order) return next();
  const sim = q.one('SELECT * FROM sims WHERE order_id = ?', order.id);
  const job = q.one("SELECT * FROM jobs WHERE order_id = ? AND type = 'provision' ORDER BY id DESC", order.id);
  const head = `<p class="crumb">${t('订单', 'Order')} #${order.id} · ${badge(order.status, req.lang)}</p>`;
  const receipt = `<div class="card">
  <h3>${t('付款明细', 'Payment')}</h3>
  <dl class="sum">
    <dt>${t('开通费', 'Activation fee')}</dt><dd>${money(order.activation_fee_micros)}</dd>
    <dt>${t('首次充值', 'Starting balance')}</dt><dd>${money(order.topup_micros)}</dd>
    <dt><b>${t('合计', 'Total')}</b></dt><dd><b>${money(order.total_micros)}</b></dd>
  </dl>
</div>`;

  if (order.status === 'pending_payment') {
    const p = q.one("SELECT * FROM payments WHERE order_id = ? ORDER BY id DESC", order.id);
    return res.send(layout(req, {
      title: t('等待付款', 'Awaiting payment'), refresh: 5,
      body: `${head}<div class="card"><h1>${t('等待付款确认', 'Waiting for payment')}</h1>
<p>${t('付款确认后会自动开始开通，本页会自动刷新。', 'Setup starts automatically once the payment is confirmed. This page refreshes on its own.')}</p>
${p?.provider === 'mock' ? `<p><a class="btn" href="/mock-pay/${esc(p.token)}">${t('去付款', 'Pay now')}</a></p>` : ''}</div>${receipt}`,
    }));
  }

  if (order.status === 'provisioning') {
    const idx = Math.max(0, STEPS.findIndex((s) => s[0] === job?.step));
    return res.send(layout(req, {
      title: t('正在开通', 'Setting up'), refresh: 3,
      body: `${head}<div class="card">
  <h1>${t('付款成功，正在开通', 'Payment received — setting up your eSIM')}</h1>
  <p>${t('通常需要一到两分钟。本页会自动刷新，完成后也会发邮件给你，可以放心关闭。', 'This usually takes a minute or two. This page refreshes on its own and we will also email you, so it is safe to close it.')}</p>
  <ol class="steps">${STEPS.map((s, i) => `<li class="${i < idx ? 'done' : i === idx ? 'now' : ''}">${t(s[1], s[2])}</li>`).join('')}</ol>
</div>${receipt}`,
    }));
  }

  if (order.status === 'failed') {
    return res.send(layout(req, {
      title: t('开通遇到问题', 'Setup problem'),
      body: `${head}<div class="card">
  <h1>${t('开通遇到问题', 'We hit a problem setting up your eSIM')}</h1>
  <p>${t('你的付款已收到，余额安全。我们已收到通知并会尽快处理，完成后会发邮件给你，无需重新购买。',
    'Your payment was received and your balance is safe. We have been alerted and will finish the setup; you will get an email when it is ready. There is no need to buy again.')}</p>
</div>${receipt}`,
    }));
  }

  // active
  const qr = await qrSvg(sim.activation_code);
  res.send(layout(req, {
    title: t('你的 eSIM', 'Your eSIM'),
    body: `${head}
<section class="grid2">
  <div class="card center">
    <h1>${t('你的 eSIM 已就绪', 'Your eSIM is ready')}</h1>
    <p class="number">${esc(phone(sim.phone_number))}</p>
    <div class="qr">${qr}</div>
    <p class="hint">${t('用手机相机扫描二维码安装', 'Scan with your phone camera to install')}</p>
    <p>${badge(sim.status, req.lang)}</p>
    ${usageBar(sim.period_data_mb, sim.data_limit_mb, t)}
  </div>
  <div>
    <div class="card">${installGuide(t, sim.activation_code)}</div>
    ${receipt}
    <div class="card">
      <h3>${t('管理余额与用量', 'Manage balance and usage')}</h3>
      <p>${t('登录账户可查看余额、数据用量、通话记录并充值。', 'Sign in to see your balance, data usage and call history, and to top up.')}</p>
      <a class="btn" href="/login">${t('登录我的账户', 'Sign in to my account')}</a>
    </div>
  </div>
</section>`,
  }));
}));

router.get('/o/:token/qr.png', wrap(async (req, res, next) => {
  const order = q.one('SELECT id FROM orders WHERE token = ?', req.params.token);
  const sim = order && q.one('SELECT activation_code FROM sims WHERE order_id = ?', order.id);
  if (!sim?.activation_code) return next();
  res.type('png').set('Cache-Control', 'private, max-age=3600').send(await qrPng(sim.activation_code));
}));

// ---- Sign-in by emailed link ----
function loginPage(req, { sent = false, error = '', devLink = '' } = {}) {
  const t = tr(req);
  return layout(req, {
    title: t('登录', 'Sign in'),
    body: `<div class="card narrow">
  <h1>${t('登录', 'Sign in')}</h1>
  ${sent
    ? `<p>${t('如果该邮箱有账户，登录链接已发送，15 分钟内有效。', 'If that email has an account, a sign-in link is on its way. It is valid for 15 minutes.')}</p>
       ${devLink ? `<p class="hint">${t('演示模式（邮件未真实发送），直接使用此链接：', 'Demo mode (email not actually sent) — use this link:')}<br><a href="${esc(devLink)}">${esc(devLink)}</a></p>` : ''}`
    : `<p>${t('输入购买时使用的邮箱，我们会发送一个登录链接。', 'Enter the email you bought with and we will send you a sign-in link.')}</p>
       ${error ? `<p class="error">${esc(error)}</p>` : ''}
       <form method="post" action="/login">
         <label for="email">${t('邮箱', 'Email')}</label>
         <input id="email" name="email" type="email" required autocomplete="email" placeholder="you@example.com">
         <button class="btn primary">${t('发送登录链接', 'Send sign-in link')}</button>
       </form>`}
</div>`,
  });
}

router.get('/login', (req, res) => (req.user ? res.redirect('/account') : res.send(loginPage(req))));

router.post('/login', wrap(async (req, res) => {
  const t = tr(req);
  const email = normalizeEmail(req.body.email);
  if (!isEmail(email)) return res.status(400).send(loginPage(req, { error: t('请输入有效的邮箱。', 'Enter a valid email address.') }));
  const user = q.one('SELECT * FROM users WHERE email = ?', email);
  let devLink = '';
  if (user) {
    const recent = q.one('SELECT COUNT(*) n FROM login_tokens WHERE user_id = ? AND expires_at > ?', user.id, new Date(Date.now() + 10 * 60_000).toISOString()).n;
    if (recent < 5) {
      const url = createLoginLink(user.id);
      await sendLoginLink({ email, url });
      // Only without a real mailer and outside production: show the link so the demo is usable.
      if (modes.email === 'log' && !config.isProd) devLink = url;
    }
  }
  res.send(loginPage(req, { sent: true, devLink }));
}));

router.get('/auth/:token', (req, res) => {
  const t = tr(req);
  const userId = consumeLoginToken(req.params.token);
  if (!userId) {
    return res.status(400).send(layout(req, {
      title: t('链接已失效', 'Link expired'),
      body: `<div class="card narrow"><h1>${t('链接已失效', 'This link has expired')}</h1>
<p>${t('登录链接只能使用一次，且 15 分钟内有效。', 'Sign-in links work once and expire after 15 minutes.')}</p>
<a class="btn primary" href="/login">${t('重新获取', 'Get a new link')}</a></div>`,
    }));
  }
  startSession(res, userId);
  res.redirect('/account');
});

router.post('/logout', (req, res) => {
  endSession(req, res);
  res.redirect('/');
});

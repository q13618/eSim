// Customer self-service: balance, top-up, usage, calls, number, QR code.
import { Router } from 'express';
import { q, setting } from '../db.js';
import { toMicros } from '../money.js';
import { createPayment } from '../payments.js';
import { requireUser } from '../auth.js';
import { layout, tr, esc, money, phone, when, badge, qrSvg, qrPng, installGuide, usageBar } from '../views/ui.js';
import { topupOptions } from './public.js';

export const router = Router();
router.use(requireUser);
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const LEDGER = {
  topup: ['充值', 'Top-up'],
  activation: ['开通费', 'Activation fee'],
  data: ['数据', 'Data'],
  voice: ['通话', 'Call'],
  monthly: ['月费', 'Monthly fee'],
  adjustment: ['调整', 'Adjustment'],
};

function ledgerTable(req, rows) {
  const t = tr(req);
  if (!rows.length) return `<p class="empty">${t('暂无记录', 'Nothing yet')}</p>`;
  return `<div class="table"><table>
<thead><tr><th>${t('时间', 'When')}</th><th>${t('类型', 'Type')}</th><th>${t('说明', 'Details')}</th><th class="num">${t('金额', 'Amount')}</th><th class="num">${t('余额', 'Balance')}</th></tr></thead>
<tbody>${rows.map((r) => `<tr>
  <td>${when(r.created_at, req.lang)}</td>
  <td>${t(...(LEDGER[r.type] || [r.type, r.type]))}</td>
  <td>${r.quantity != null ? `${r.quantity} ${esc(r.unit)}` : ''}${r.type === 'voice' ? ` · ${esc(r.description.replace(/^Call (to|from) /, ''))}` : ''}</td>
  <td class="num ${r.amount_micros >= 0 ? 'pos' : ''}">${r.amount_micros > 0 ? '+' : ''}${money(r.amount_micros)}</td>
  <td class="num">${money(r.balance_after_micros)}</td>
</tr>`).join('')}</tbody></table></div>`;
}

router.get('/', (req, res) => {
  const t = tr(req);
  const user = req.user;
  const sims = q.all('SELECT * FROM sims WHERE user_id = ? ORDER BY id DESC', user.id);
  const ledger = q.all('SELECT * FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT 30', user.id);
  const options = topupOptions();
  const suspended = sims.some((s) => s.status === 'suspended');
  const low = user.balance_micros < setting('low_balance_threshold');

  res.send(layout(req, {
    title: t('我的账户', 'My account'),
    body: `
${req.query.paid ? `<p class="notice ok">${t('充值成功，余额已更新。', 'Top-up received. Your balance is updated.')}</p>` : ''}
${suspended ? `<p class="notice bad">${t('余额已用完，线路已停机。充值后会自动恢复。', 'Your balance has run out and your line is suspended. It resumes automatically when you top up.')}</p>` : ''}
<section class="grid2">
  <div class="card">
    <p class="label">${t('余额', 'Balance')}</p>
    <p class="big ${user.balance_micros <= 0 ? 'neg' : ''}">${money(user.balance_micros)}</p>
    ${low && !suspended ? `<p class="hint warn">${t('余额不足，用完后会自动停机。', 'Your balance is low. The line is suspended when it reaches zero.')}</p>` : ''}
    <p class="hint">${esc(user.email)}</p>
  </div>
  <form class="card" method="post" action="/account/topup">
    <h3>${t('充值', 'Top up')}</h3>
    <div class="choices">
      ${options.map((n, i) => `<label class="choice"><input type="radio" name="amount" value="${n}" ${i === 0 ? 'checked' : ''}><span>$${n}</span></label>`).join('')}
    </div>
    <button class="btn primary">${t('去付款', 'Continue to payment')}</button>
  </form>
</section>

<h2>${t('我的 eSIM', 'My eSIMs')}</h2>
${sims.length ? sims.map((s) => `<a class="card sim" href="${s.status === 'provisioning' || s.status === 'failed' ? `/o/${q.one('SELECT token FROM orders WHERE id = ?', s.order_id).token}` : `/account/sim/${s.id}`}">
  <div class="sim-head"><span class="number sm">${esc(phone(s.phone_number))}</span>${badge(s.status, req.lang)}</div>
  ${s.data_limit_mb ? usageBar(s.period_data_mb, s.data_limit_mb, t) : ''}
  <span class="more">${t('用量、通话记录和二维码 →', 'Usage, calls and QR code →')}</span>
</a>`).join('') : `<p class="empty">${t('还没有 eSIM。', 'No eSIMs yet.')} <a href="/">${t('去购买', 'Buy one')}</a></p>`}
<p><a href="/">${t('再买一张 eSIM', 'Buy another eSIM')}</a></p>

<h2>${t('余额明细', 'Balance history')}</h2>
${ledgerTable(req, ledger)}`,
  }));
});

router.post('/topup', wrap(async (req, res) => {
  const amount = Number(req.body.amount);
  if (!topupOptions().includes(amount) || toMicros(amount) < setting('min_topup')) return res.redirect('/account');
  const pay = await createPayment({
    userId: req.user.id, email: req.user.email, kind: 'topup', amountMicros: toMicros(amount),
    description: `Nyquiste eSIM balance top-up $${amount}`,
  });
  res.redirect(303, pay.url);
}));

const ownSim = (req) => q.one('SELECT * FROM sims WHERE id = ? AND user_id = ?', Number(req.params.id), req.user.id);

router.get('/sim/:id', wrap(async (req, res, next) => {
  const t = tr(req);
  const sim = ownSim(req);
  if (!sim || !sim.activation_code) return next();
  const calls = q.all('SELECT * FROM calls WHERE sim_id = ? ORDER BY started_at DESC LIMIT 100', sim.id);
  const data = q.all("SELECT * FROM ledger WHERE sim_id = ? AND type = 'data' ORDER BY id DESC LIMIT 30", sim.id);
  const totals = q.one(`SELECT
      COALESCE(SUM(CASE WHEN type = 'data' THEN -amount_micros END), 0) data,
      COALESCE(SUM(CASE WHEN type = 'voice' THEN -amount_micros END), 0) voice,
      COALESCE(SUM(CASE WHEN type = 'voice' THEN quantity END), 0) minutes
    FROM ledger WHERE sim_id = ? AND created_at >= ?`, sim.id, new Date().toISOString().slice(0, 8) + '01');
  const installed = sim.install_status === 'installed';
  const qr = await qrSvg(sim.activation_code);

  res.send(layout(req, {
    title: phone(sim.phone_number),
    body: `<p class="crumb"><a href="/account">← ${t('我的账户', 'My account')}</a></p>
${sim.status === 'suspended' ? `<p class="notice bad">${t('线路已停机，充值后自动恢复。', 'This line is suspended. It resumes automatically when you top up.')} <a href="/account">${t('去充值', 'Top up')}</a></p>` : ''}
${sim.status === 'data_capped' ? `<p class="notice warn">${t(`本周期数据已达 ${sim.data_limit_mb} MB 上限，下个计费周期自动恢复。通话不受影响。`, `You have reached the ${sim.data_limit_mb} MB data cap for this cycle. Data resumes next billing cycle. Calls still work.`)}</p>` : ''}
<section class="grid2">
  <div class="card">
    <p class="label">${t('号码', 'Number')}</p>
    <p class="number">${esc(phone(sim.phone_number))}</p>
    <p>${badge(sim.status, req.lang)}</p>
    ${usageBar(sim.period_data_mb, sim.data_limit_mb, t)}
    <dl class="sum">
      <dt>${t('本月数据费用', 'Data charges this month')}</dt><dd>${money(totals.data)}</dd>
      <dt>${t('本月通话', 'Calls this month')}</dt><dd>${totals.minutes} ${t('分钟', 'min')} · ${money(totals.voice)}</dd>
      <dt>ICCID</dt><dd><code>${esc(sim.iccid)}</code></dd>
    </dl>
  </div>
  <div class="card center">
    <h3>${t('安装二维码', 'Install QR code')}</h3>
    ${installed ? `<p class="hint">${t('此 eSIM 已安装在一台设备上，二维码不能再次使用。', 'This eSIM is already installed on a device. The QR code cannot be used again.')}</p>` : ''}
    <div class="qr ${installed ? 'used' : ''}">${qr}</div>
  </div>
</section>
<div class="card">${installGuide(t, sim.activation_code)}</div>

<h2>${t('通话记录', 'Call history')}</h2>
${calls.length ? `<div class="table"><table>
<thead><tr><th>${t('时间', 'When')}</th><th>${t('方向', 'Direction')}</th><th>${t('对方号码', 'Other party')}</th><th class="num">${t('时长', 'Duration')}</th><th class="num">${t('计费分钟', 'Billed min')}</th><th class="num">${t('费用', 'Charge')}</th></tr></thead>
<tbody>${calls.map((c) => `<tr>
  <td>${when(c.started_at, req.lang)}</td>
  <td>${c.direction === 'inbound' ? t('呼入', 'Incoming') : t('呼出', 'Outgoing')}</td>
  <td>${esc(phone(c.direction === 'inbound' ? c.from_number : c.to_number))}</td>
  <td class="num">${Math.floor(c.duration_sec / 60)}:${String(c.duration_sec % 60).padStart(2, '0')}</td>
  <td class="num">${c.billed_min}</td>
  <td class="num">${money(c.charge_micros)}</td>
</tr>`).join('')}</tbody></table></div>` : `<p class="empty">${t('暂无通话', 'No calls yet')}</p>`}

<h2>${t('数据扣费记录', 'Data charges')}</h2>
${ledgerTable(req, data)}`,
  }));
}));

router.get('/sim/:id/qr.png', wrap(async (req, res, next) => {
  const sim = ownSim(req);
  if (!sim?.activation_code) return next();
  res.type('png').send(await qrPng(sim.activation_code));
}));

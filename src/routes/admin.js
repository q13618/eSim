// Admin panel (Chinese only): orders, SIMs, failed-job retry, rates, margin.
import { Router } from 'express';
import { config, modes } from '../config.js';
import { q, setting, setSetting } from '../db.js';
import { toMicros, plain } from '../money.js';
import { adminLogin, requireAdmin, setCookie } from '../auth.js';
import { post, enforceBalance, syncUsage, marginReport } from '../billing.js';
import { retryJob, runDueJobs } from '../jobs.js';
import { resendEmail } from '../mailer.js';
import { mock } from '../telnyx/index.js';
import { esc, money, phone, when, badge } from '../views/ui.js';

export const router = Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const NAV = [
  ['/admin', '概览'], ['/admin/orders', '订单'], ['/admin/sims', 'SIM'], ['/admin/jobs', '任务'],
  ['/admin/users', '用户'], ['/admin/emails', '邮件'], ['/admin/settings', '费率与设置'],
];

function page(req, title, body) {
  const failed = q.one("SELECT COUNT(*) n FROM jobs WHERE status = 'failed'").n;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Nyquiste 后台</title><link rel="stylesheet" href="/style.css"></head>
<body class="admin">
<header class="top"><div class="wrap wide">
  <a class="brand" href="/admin"><span class="mark"></span>Nyquiste 后台</a>
  <nav>${NAV.map(([href, label]) => `<a href="${href}" class="${req.path === href.replace('/admin', '') || (href === '/admin' && req.path === '/') ? 'on' : ''}">${label}${href === '/admin/jobs' && failed ? ` <span class="badge bad">${failed}</span>` : ''}</a>`).join('')}
  <form method="post" action="/admin/logout" class="inline"><button class="link">退出</button></form></nav>
</div></header>
<main class="wrap wide">
<p class="modes">Telnyx：<b>${modes.telnyx === 'live' ? '真实' : '模拟'}</b> · 支付：<b>${modes.payments === 'stripe' ? 'Stripe' : '模拟'}</b> · 邮件：<b>${modes.email === 'resend' ? 'Resend' : '仅记录'}</b></p>
${req.query.msg ? `<p class="notice ok">${esc(req.query.msg)}</p>` : ''}
<h1>${esc(title)}</h1>
${body}
</main></body></html>`;
}

const back = (res, path, msg) => res.redirect(303, `${path}${msg ? `?msg=${encodeURIComponent(msg)}` : ''}`);
const table = (head, rows) => rows.length
  ? `<div class="table"><table><thead><tr>${head.map((h) => `<th${h.startsWith('#') ? ' class="num"' : ''}>${h.replace(/^#/, '')}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`
  : '<p class="empty">暂无数据</p>';

// ---- Login ----
router.get('/login', (req, res) => {
  if (req.isAdmin) return res.redirect('/admin');
  res.send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>后台登录</title><link rel="stylesheet" href="/style.css"></head>
<body><main class="wrap"><div class="card narrow"><h1>后台登录</h1>
${config.adminPassword ? '' : '<p class="error">未设置 ADMIN_PASSWORD，后台已禁用。</p>'}
${req.query.e ? '<p class="error">密码不正确。</p>' : ''}
${!config.isProd && config.adminPassword === 'admin' ? '<p class="hint">开发模式默认密码：admin</p>' : ''}
<form method="post" action="/admin/login"><label for="pw">密码</label><input id="pw" type="password" name="password" required autofocus>
<button class="btn primary">登录</button></form></div></main></body></html>`);
});

router.post('/login', (req, res) => {
  if (adminLogin(res, String(req.body.password || ''))) return res.redirect('/admin');
  res.redirect('/admin/login?e=1');
});

router.use(requireAdmin);

router.post('/logout', (req, res) => {
  setCookie(res, 'adm', '', 0);
  res.redirect('/admin/login');
});

// ---- Dashboard: counts + revenue / cost / margin ----
router.get('/', (req, res) => {
  const m = marginReport();
  const count = (sql) => q.one(sql).n;
  const names = { activation: '开通费', data: '数据', voice: '通话', monthly: '月费' };
  const pct = (l) => (l.revenue > 0 ? `${((l.margin / l.revenue) * 100).toFixed(1)}%` : '—');
  res.send(page(req, '概览', `
<div class="stats">
  <div><span>已付订单</span><b>${count("SELECT COUNT(*) n FROM orders WHERE status != 'pending_payment'")}</b></div>
  <div><span>在用 SIM</span><b>${count("SELECT COUNT(*) n FROM sims WHERE status IN ('active','data_capped')")}</b></div>
  <div><span>停机 SIM</span><b>${count("SELECT COUNT(*) n FROM sims WHERE status = 'suspended'")}</b></div>
  <div><span>失败任务</span><b class="${count("SELECT COUNT(*) n FROM jobs WHERE status = 'failed'") ? 'neg' : ''}">${count("SELECT COUNT(*) n FROM jobs WHERE status = 'failed'")}</b></div>
  <div><span>累计收款</span><b>${money(m.topups)}</b></div>
  <div><span>用户余额合计（负债）</span><b>${money(m.liability)}</b></div>
</div>

<h2>成本与毛利</h2>
<p class="hint">收入 = 已从用户余额扣除的金额；成本 = 对应的上游成本（通话取 Telnyx 话单实际成本，数据按设置的成本单价估算）。充值本身不计收入。</p>
${table(['项目', '#笔数', '#收入', '#成本', '#毛利', '#毛利率'], [
    ...m.lines.map((l) => `<tr><td>${names[l.type]}</td><td class="num">${l.n}</td><td class="num">${money(l.revenue)}</td><td class="num">${money(l.cost)}</td><td class="num">${money(l.margin)}</td><td class="num">${pct(l)}</td></tr>`),
    `<tr class="total"><td>合计</td><td></td><td class="num">${money(m.total.revenue)}</td><td class="num">${money(m.total.cost)}</td><td class="num">${money(m.total.margin)}</td><td class="num">${pct(m.total)}</td></tr>`,
  ])}

<h2>操作</h2>
<form method="post" action="/admin/sync" class="inline"><button class="btn">立即同步用量并扣费</button></form>
<p class="hint">后台每 ${setting('usage_sync_interval_sec')} 秒自动同步一次。</p>`));
});

router.post('/sync', wrap(async (req, res) => {
  const r = await syncUsage();
  await runDueJobs();
  back(res, req.body.back || '/admin', r.skipped ? '同步正在进行中' : `已同步 ${r.sims} 张 SIM${r.errors.length ? `，${r.errors.length} 个错误：${r.errors.join(' | ')}` : ''}`);
}));

// ---- Orders ----
router.get('/orders', (req, res) => {
  const rows = q.all(`SELECT o.*, u.email, s.id sim_id, s.phone_number FROM orders o JOIN users u ON u.id = o.user_id
                      LEFT JOIN sims s ON s.order_id = o.id ORDER BY o.id DESC LIMIT 200`);
  res.send(page(req, '订单', table(['订单', '时间', '邮箱', '状态', '#金额', '号码', ''], rows.map((o) => `<tr>
  <td>#${o.id}</td><td>${when(o.created_at)}</td><td>${esc(o.email)}</td><td>${badge(o.status)}</td>
  <td class="num">${money(o.total_micros)}</td>
  <td>${o.sim_id ? `<a href="/admin/sims/${o.sim_id}">${esc(phone(o.phone_number))}</a>` : '—'}</td>
  <td><a href="/o/${esc(o.token)}">订单页</a></td></tr>`))));
});

// ---- SIMs ----
router.get('/sims', (req, res) => {
  const rows = q.all('SELECT s.*, u.email, u.balance_micros FROM sims s JOIN users u ON u.id = s.user_id ORDER BY s.id DESC LIMIT 200');
  res.send(page(req, 'SIM', table(['SIM', '号码', '邮箱', '状态', 'Telnyx 状态', '#本周期数据', '#用户余额', '上次同步'], rows.map((s) => `<tr>
  <td><a href="/admin/sims/${s.id}">#${s.id}</a></td><td>${esc(phone(s.phone_number))}</td><td>${esc(s.email)}</td><td>${badge(s.status)}</td>
  <td>${esc(s.telnyx_status || '—')}</td><td class="num">${s.period_data_mb.toFixed(2)} / ${s.data_limit_mb ?? '—'} MB</td>
  <td class="num">${money(s.balance_micros)}</td><td>${when(s.last_synced_at)}</td></tr>`))));
});

router.get('/sims/:id', (req, res, next) => {
  const s = q.one('SELECT s.*, u.email, u.balance_micros FROM sims s JOIN users u ON u.id = s.user_id WHERE s.id = ?', Number(req.params.id));
  if (!s) return next();
  const jobs = q.all('SELECT * FROM jobs WHERE sim_id = ? ORDER BY id DESC', s.id);
  const ledger = q.all('SELECT * FROM ledger WHERE sim_id = ? ORDER BY id DESC LIMIT 50', s.id);
  const sim = modes.telnyx === 'mock' && s.telnyx_sim_id ? `
<h2>模拟用量（仅模拟模式）</h2>
<div class="row">
  <form method="post" action="/admin/sims/${s.id}/simulate" class="inline"><input type="hidden" name="kind" value="data">
    <input name="mb" type="number" step="0.1" min="0.1" value="10" class="short"> MB <button class="btn">模拟数据</button></form>
  <form method="post" action="/admin/sims/${s.id}/simulate" class="inline"><input type="hidden" name="kind" value="call">
    <input name="sec" type="number" min="1" value="130" class="short"> 秒
    <select name="direction"><option value="outbound">呼出</option><option value="inbound">呼入</option></select> <button class="btn">模拟通话</button></form>
  <form method="post" action="/admin/sims/${s.id}/simulate" class="inline"><input type="hidden" name="kind" value="cycle"><button class="btn">模拟新计费周期</button></form>
</div>
<p class="hint">模拟后会立即同步并扣费。</p>` : '';
  res.send(page(req, `SIM #${s.id}`, `
<dl class="kv">
  <dt>状态</dt><dd>${badge(s.status)} · Telnyx：${esc(s.telnyx_status || '—')} · 安装：${esc(s.install_status || '—')}</dd>
  <dt>号码</dt><dd>${esc(phone(s.phone_number))}</dd>
  <dt>用户</dt><dd>${esc(s.email)} · 余额 ${money(s.balance_micros)}</dd>
  <dt>Telnyx SIM ID</dt><dd><code>${esc(s.telnyx_sim_id || '—')}</code></dd>
  <dt>ICCID</dt><dd><code>${esc(s.iccid || '—')}</code></dd>
  <dt>激活码</dt><dd><code>${esc(s.activation_code || '—')}</code></dd>
  <dt>本周期数据</dt><dd>${s.period_data_mb.toFixed(3)} / ${s.data_limit_mb ?? '—'} MB（已计费 ${s.billed_data_mb.toFixed(3)} MB）</dd>
  <dt>上次同步</dt><dd>${when(s.last_synced_at)}</dd>
</dl>
<form method="post" action="/admin/sync" class="inline"><input type="hidden" name="back" value="/admin/sims/${s.id}"><button class="btn">立即同步</button></form>
${sim}
<h2>任务</h2>
${jobTable(jobs)}
<h2>扣费记录</h2>
${table(['时间', '类型', '说明', '#金额', '#成本'], ledger.map((l) => `<tr><td>${when(l.created_at)}</td><td>${esc(l.type)}</td><td>${esc(l.description)}</td><td class="num">${money(l.amount_micros)}</td><td class="num">${money(l.cost_micros)}</td></tr>`))}`));
});

router.post('/sims/:id/simulate', wrap(async (req, res, next) => {
  if (modes.telnyx !== 'mock') return next();
  const s = q.one('SELECT * FROM sims WHERE id = ?', Number(req.params.id));
  if (!s?.telnyx_sim_id) return next();
  let r = { ok: true };
  if (req.body.kind === 'data') r = mock.simulateData(s.telnyx_sim_id, Math.max(0.1, Number(req.body.mb) || 0));
  else if (req.body.kind === 'call') r = mock.simulateCall(s.telnyx_sim_id, Math.max(1, Math.round(Number(req.body.sec) || 0)), req.body.direction === 'inbound' ? 'inbound' : 'outbound');
  else if (req.body.kind === 'cycle') mock.simulateNewCycle(s.telnyx_sim_id);
  if (r.ok) {
    await syncUsage();
    await runDueJobs();
  }
  back(res, `/admin/sims/${s.id}`, r.ok ? '已模拟并同步' : `无法模拟：${r.reason}`);
}));

// ---- Jobs ----
function jobTable(jobs) {
  return table(['任务', '类型', '步骤', '状态', '#重试', '关联', '最近错误', '更新时间', ''], jobs.map((j) => `<tr>
  <td>#${j.id}</td><td>${esc(j.type)}</td><td>${esc(j.step)}</td><td>${badge(j.status)}</td><td class="num">${j.attempts}</td>
  <td>${j.order_id ? `订单 #${j.order_id} ` : ''}${j.sim_id ? `<a href="/admin/sims/${j.sim_id}">SIM #${j.sim_id}</a>` : ''}</td>
  <td class="err">${esc(j.last_error || '')}</td><td>${when(j.updated_at)}</td>
  <td>${j.status === 'failed' ? `<form method="post" action="/admin/jobs/${j.id}/retry" class="inline"><button class="btn small">重试</button></form>` : ''}</td></tr>`));
}

router.get('/jobs', (req, res) => {
  const failed = q.all("SELECT * FROM jobs WHERE status = 'failed' ORDER BY id DESC");
  const rest = q.all("SELECT * FROM jobs WHERE status != 'failed' ORDER BY id DESC LIMIT 100");
  res.send(page(req, '任务', `
<h2>失败任务</h2>
<p class="hint">重试会从失败的那一步继续，不会重复购买 eSIM。</p>
${jobTable(failed)}
<h2>最近任务</h2>
${jobTable(rest)}`));
});

router.post('/jobs/:id/retry', wrap(async (req, res) => {
  const ok = retryJob(Number(req.params.id));
  if (ok) await runDueJobs();
  back(res, '/admin/jobs', ok ? '已重新排队' : '该任务不是失败状态');
}));

// ---- Users ----
router.get('/users', (req, res) => {
  const rows = q.all('SELECT u.*, (SELECT COUNT(*) FROM sims s WHERE s.user_id = u.id) sims FROM users u ORDER BY u.id DESC LIMIT 200');
  res.send(page(req, '用户', table(['用户', '邮箱', '#SIM', '#余额', '注册时间', '调整余额'], rows.map((u) => `<tr>
  <td>#${u.id}</td><td>${esc(u.email)}</td><td class="num">${u.sims}</td><td class="num">${money(u.balance_micros)}</td><td>${when(u.created_at)}</td>
  <td><form method="post" action="/admin/users/${u.id}/adjust" class="inline">
    <input name="amount" type="number" step="0.01" placeholder="±美元" class="short" required>
    <input name="note" placeholder="原因" required><button class="btn small">提交</button></form></td></tr>`))));
});

router.post('/users/:id/adjust', wrap(async (req, res) => {
  const user = q.one('SELECT * FROM users WHERE id = ?', Number(req.params.id));
  const amount = Number(req.body.amount);
  if (!user || !Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1000) return back(res, '/admin/users', '金额无效');
  post({ userId: user.id, type: 'adjustment', amount: toMicros(amount), description: `Admin: ${String(req.body.note || '').slice(0, 200)}` });
  await enforceBalance(user.id);
  await runDueJobs();
  back(res, '/admin/users', `已调整 ${user.email} 的余额`);
}));

// ---- Emails ----
router.get('/emails', (req, res) => {
  const rows = q.all('SELECT * FROM emails ORDER BY id DESC LIMIT 200');
  res.send(page(req, '邮件', table(['#', '时间', '收件人', '类型', '主题', '状态', ''], rows.map((e) => `<tr>
  <td>${e.id}</td><td>${when(e.created_at)}</td><td>${esc(e.to_email)}</td><td>${esc(e.kind)}</td>
  <td><a href="/admin/emails/${e.id}">${esc(e.subject)}</a></td><td>${badge(e.status)}${e.error ? `<div class="err">${esc(e.error)}</div>` : ''}</td>
  <td><form method="post" action="/admin/emails/${e.id}/resend" class="inline"><button class="btn small">重发</button></form></td></tr>`))));
});

router.get('/emails/:id', (req, res, next) => {
  const e = q.one('SELECT * FROM emails WHERE id = ?', Number(req.params.id));
  if (!e) return next();
  // The stored HTML is our own template output; sandbox it anyway.
  res.send(page(req, e.subject, `<p class="hint">收件人：${esc(e.to_email)} · ${when(e.created_at)} · ${badge(e.status)}</p>
<iframe class="mail" sandbox srcdoc="${esc(e.html)}"></iframe>`));
});

router.post('/emails/:id/resend', wrap(async (req, res) => {
  const r = await resendEmail(Number(req.params.id));
  back(res, '/admin/emails', r ? `已重发（${r.status}）` : '邮件不存在');
}));

// ---- Settings ----
const FIELDS = [
  ['售价', [
    ['activation_fee', '开通费（一次性）', 'money'],
    ['data_price_per_mb', '数据售价 / MB', 'money'],
    ['voice_price_per_min', '通话售价 / 分钟', 'money'],
    ['monthly_fee', '月费（0 = 不收）', 'money'],
    ['topup_options', '充值档位（美元，逗号分隔）', 'text'],
    ['min_topup', '最低充值', 'money'],
  ]],
  ['成本（用于毛利计算）', [
    ['data_cost_per_mb', '数据成本 / MB', 'money'],
    ['voice_cost_per_min', '通话成本 / 分钟（话单无成本时使用）', 'money'],
    ['sim_purchase_cost', 'eSIM 采购成本（一次性）', 'money'],
    ['sim_monthly_cost', 'SIM 月成本', 'money'],
  ]],
  ['风控', [
    ['data_limit_mb', '每周期数据上限（MB，仅对新开通的 eSIM 生效）', 'number'],
    ['low_balance_threshold', '余额不足提醒阈值', 'money'],
    ['suspend_threshold', '停机阈值（余额 ≤ 此值即停机）', 'money'],
    ['usage_sync_interval_sec', '用量同步间隔（秒）', 'number'],
  ]],
];

router.get('/settings', (req, res) => {
  res.send(page(req, '费率与设置', `<form method="post" action="/admin/settings" class="settings">
${FIELDS.map(([group, fields]) => `<fieldset><legend>${group}</legend>
${fields.map(([key, label, type]) => `<label for="${key}">${label}</label>
<input id="${key}" name="${key}" ${type === 'text' ? '' : 'type="number" step="any" min="0"'} value="${esc(type === 'money' ? plain(setting(key)) : setting(key))}" required>`).join('')}
</fieldset>`).join('')}
<button class="btn primary">保存</button>
<p class="hint">金额单位为美元。修改后立即生效，只影响之后的扣费。</p>
</form>`));
});

router.post('/settings', (req, res) => {
  for (const [, fields] of FIELDS) {
    for (const [key, , type] of fields) {
      const raw = String(req.body[key] ?? '').trim();
      if (type === 'text') {
        const list = raw.split(',').map((s) => Number(s.trim())).filter((n) => n > 0 && n <= 500);
        if (!list.length) return back(res, '/admin/settings', '充值档位无效');
        setSetting(key, list.join(','));
        continue;
      }
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) return back(res, '/admin/settings', `「${key}」的值无效`);
      if (key === 'usage_sync_interval_sec' && n < 30) return back(res, '/admin/settings', '同步间隔不能小于 30 秒');
      if (key === 'data_limit_mb' && n <= 0) return back(res, '/admin/settings', '数据上限必须大于 0');
      setSetting(key, type === 'money' ? toMicros(n) : n);
    }
  }
  back(res, '/admin/settings', '已保存');
});

// Nyquiste eSIM — first MVP.
// Password wall → sign in with an emailed code → every account starts with
// $8.88 → "Get eSIM" → QR code on the page and by email.
import express from 'express';
import QRCode from 'qrcode';
import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { q, now, later, token, SECRET } from './db.js';
import { telnyx } from './telnyx.js';

const env = process.env;
export const config = {
  port: Number(env.PORT || 3000),
  // Render provides the public URL of the service, so BASE_URL is optional there.
  baseUrl: (env.BASE_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, ''),
  sitePassword: env.SITE_PASSWORD || (env.NODE_ENV === 'production' ? '' : 'esim'),
  resendKey: env.RESEND_API_KEY || '',
  mailFrom: env.MAIL_FROM || 'Nyquiste eSIM <esim@sms.airppp.com>',
  startBalance: Math.round(Number(env.START_BALANCE || 8.88) * 100),
  price: Math.round(Number(env.ESIM_PRICE || 8.88) * 100),
  dataLimitMb: Number(env.DATA_LIMIT_MB || 100),
  maxEsims: Number(env.MAX_ESIMS || 20), // total across all users: bounds the Telnyx bill
};

const sha = (s) => createHash('sha256').update(s).digest('hex');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = (cents) => `$${(cents / 100).toFixed(2)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safeEqual = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const phone = (n) => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(n || ''); return m ? `+1 (${m[1]}) ${m[2]}-${m[3]}` : n; };

// ---- Email (Resend). Without a key, mail is printed to the console. ----
export const outbox = []; // last few emails, for tests and local runs
async function sendEmail(to, subject, html) {
  outbox.push({ to, subject, html });
  if (outbox.length > 50) outbox.shift();
  if (!config.resendKey) { console.log(`[email → ${to}] ${subject}`); return; }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.resendKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: config.mailFrom, to: [to], subject, html }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

const mail = (inner) => `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#17202e;line-height:1.6">
<div style="font-weight:700;font-size:18px;margin-bottom:16px">Nyquiste eSIM</div>${inner}</div>`;

// ---- Provisioning. Runs in the background after "Get eSIM" so the page
// answers at once and shows progress. Each step records its result, so a
// retry (automatic or manual) continues from where it stopped and never buys
// a second eSIM. ----
async function provisionOnce(simId) {
  const sim = () => q.one('SELECT * FROM sims WHERE id = ?', simId);
  // A freshly bought eSIM is busy upstream for a few seconds, and so is a SIM
  // right after any change: Telnyx answers 422 "ongoing processing" (or 409).
  // Wait and try again, within one overall time budget.
  const deadline = Date.now() + 60_000;
  const settled = async (fn) => {
    for (;;) {
      try { return await fn(); } catch (e) {
        if (![409, 422].includes(e.status) || Date.now() + 3000 > deadline) throw e;
        await sleep(3000);
      }
    }
  };
  if (!(await sim()).telnyx_sim_id) {
    const tag = `nyquiste-sim-${simId}`;
    const bought = (await telnyx.findSimByTag(tag)) || (await telnyx.purchaseEsim(tag));
    await q.run('UPDATE sims SET telnyx_sim_id = ?, iccid = ?, phone_number = ? WHERE id = ?', bought.id, bought.iccid, bought.msisdn, simId);
  }
  const id = (await sim()).telnyx_sim_id;
  if (!(await sim()).limit_set) { // the cap goes on before the customer can install anything
    await settled(() => telnyx.setDataLimit(id, config.dataLimitMb));
    await q.run('UPDATE sims SET limit_set = 1 WHERE id = ?', simId);
  }
  if (!(await sim()).activation_code) {
    const code = await settled(() => telnyx.getActivationCode(id));
    await q.run('UPDATE sims SET activation_code = ? WHERE id = ?', code, simId);
  }
  if (!(await sim()).voice_requested) {
    await settled(() => telnyx.enableVoice(id));
    await q.run('UPDATE sims SET voice_requested = 1 WHERE id = ?', simId);
  }
  await q.run("UPDATE sims SET status = 'ready', error = NULL WHERE id = ?", simId);
  await refreshSim(await sim());
  await notify(simId);
}

const running = new Map(); // simId → promise of the background run
const ATTEMPTS = 4;

// Start (or join) the background setup of one eSIM. Unexpected failures are
// retried a few times before the customer is shown a retry button.
export function provision(simId) {
  if (running.has(simId)) return running.get(simId);
  const run = (async () => {
    await q.run('UPDATE sims SET error = NULL WHERE id = ?', simId);
    for (let attempt = 1; ; attempt++) {
      try {
        await provisionOnce(simId);
        return true;
      } catch (err) {
        console.error(`[provision] sim ${simId} attempt ${attempt}:`, err.message);
        if (attempt >= ATTEMPTS) {
          await q.run('UPDATE sims SET error = ? WHERE id = ?', String(err.message).slice(0, 500), simId);
          return false;
        }
        await sleep(telnyx.mode === 'mock' ? 0 : 5000 * attempt);
      }
    }
  })().catch((err) => { console.error('[provision]', err); return false; }).finally(() => running.delete(simId));
  running.set(simId, run);
  return run;
}

// After a restart, pick up eSIMs whose setup was interrupted.
export async function resumePending() {
  for (const s of await q.all("SELECT id FROM sims WHERE status = 'pending' AND error IS NULL")) provision(s.id);
}

// Resolves when no setup is running (used by tests).
export const idle = async () => { while (running.size) await Promise.all(running.values()); };

async function notify(simId) {
  const sim = await q.one('SELECT s.*, u.email FROM sims s JOIN users u ON u.id = s.user_id WHERE s.id = ?', simId);
  if (sim.emailed) return;
  try {
    await sendEmail(sim.email, `你的 eSIM 已就绪 / Your eSIM is ready${sim.phone_number ? ` — ${phone(sim.phone_number)}` : ''}`, mail(`
<p>你的美国 eSIM 已开通，用手机相机扫描二维码安装（手机需联网）。<br>Your US eSIM is ready. Scan this QR code with your phone camera to install (the phone must be online).</p>
${sim.phone_number ? `<p style="font-size:22px;font-weight:700;margin:8px 0">${esc(phone(sim.phone_number))}</p>` : ''}
<p><img src="${config.baseUrl}/qr/${sim.token}.png" width="220" height="220" alt="eSIM QR code" style="border:1px solid #e2e6ed;border-radius:8px"></p>
<p style="font-size:13px;color:#647084">看不到二维码？手动输入激活码 / Can't see it? Enter the code manually:<br><code style="word-break:break-all">${esc(sim.activation_code)}</code></p>
<p><a href="${config.baseUrl}/">打开网站查看安装说明 / Open the site for install instructions</a></p>
<p style="font-size:13px;color:#647084">不支持短信 · 通话仅限美国 · 每周期数据上限 ${config.dataLimitMb} MB<br>No SMS · US calling only · ${config.dataLimitMb} MB data cap per cycle</p>`));
    await q.run('UPDATE sims SET emailed = 1 WHERE id = ?', simId);
  } catch (err) {
    console.error('[email]', err.message);
  }
}

// Voice comes up a few seconds after it is requested, and the install status
// changes when the customer scans the code; mirror both when the page loads.
async function refreshSim(sim) {
  if (sim.status !== 'ready' || (sim.phone_number && sim.voice_enabled && sim.install_status === 'installed')) return sim;
  try {
    const remote = await telnyx.getSim(sim.telnyx_sim_id);
    Object.assign(sim, { phone_number: remote.msisdn || sim.phone_number, voice_enabled: remote.voiceEnabled ? 1 : 0, install_status: remote.installStatus });
    await q.run('UPDATE sims SET phone_number = ?, voice_enabled = ?, install_status = ? WHERE id = ?', sim.phone_number, sim.voice_enabled, sim.install_status, sim.id);
  } catch (err) {
    console.error('[refresh]', err.message);
  }
  return sim;
}

// ---- HTML ----
function page(req, { title, body, refresh = 0 }) {
  const t = req.t;
  const other = req.lang === 'en' ? 'zh' : 'en';
  return `<!doctype html><html lang="${req.lang === 'en' ? 'en' : 'zh-CN'}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ''}
<title>${esc(title)} · Nyquiste eSIM</title><link rel="stylesheet" href="/style.css"></head><body>
${telnyx.mode === 'mock' ? `<div class="demo">${t('演示模式：未配置 Telnyx，eSIM 为模拟', 'Demo mode: Telnyx is not configured, eSIMs are simulated')}</div>` : ''}
<header class="top"><div class="wrap"><a class="brand" href="/"><span class="mark"></span>Nyquiste eSIM</a><nav>
${req.user ? `<span>${esc(req.user.email)}</span><form method="post" action="/logout" class="inline"><button class="link">${t('退出', 'Sign out')}</button></form>` : ''}
<a href="?lang=${other}">${other === 'en' ? 'English' : '中文'}</a></nav></div></header>
<main class="wrap">${body}</main></body></html>`;
}

const card = (inner) => `<div class="card narrow">${inner}</div>`;

async function simCard(req, sim) {
  const t = req.t;
  if (sim.status !== 'ready' && (running.has(sim.id) || !sim.error)) {
    const steps = [
      [sim.telnyx_sim_id, t('购买 eSIM', 'Buying your eSIM')],
      [sim.limit_set, t('设置数据上限', 'Setting the data cap')],
      [sim.activation_code, t('获取二维码', 'Fetching your QR code')],
      [sim.voice_requested, t('开通通话', 'Enabling calls')],
    ];
    const now = steps.findIndex((x) => !x[0]);
    return `<div class="card"><h3>${t('正在开通你的 eSIM…', 'Setting up your eSIM…')}</h3>
<p>${t('通常不到一分钟。本页会自动刷新，完成后也会发邮件给你。', 'This usually takes under a minute. This page refreshes on its own, and we will email you when it is ready.')}</p>
<ol class="steps">${steps.map((x, i) => `<li class="${x[0] ? 'done' : i === now ? 'now' : ''}">${x[1]}</li>`).join('')}</ol></div>`;
  }
  if (sim.status !== 'ready') {
    return `<div class="card"><h3>eSIM #${sim.id} · <span class="badge bad">${t('开通未完成', 'Setup incomplete')}</span></h3>
<p>${t('开通时遇到问题，已自动重试多次仍未成功。费用只扣了一次；点重试会从出错的地方继续，不会重复购买。', 'Setup ran into a problem and automatic retries did not fix it. You were charged once; retry continues from where it stopped and does not buy again.')}</p>
<p class="err">${esc(sim.error || '')}</p>
<form method="post" action="/esim/${sim.id}/retry"><button class="btn primary">${t('重试', 'Retry')}</button></form></div>`;
  }
  const installed = sim.install_status === 'installed';
  const qr = await QRCode.toString(sim.activation_code, { type: 'svg', margin: 1 });
  const [, smdp = '', code = ''] = sim.activation_code.split('$');
  const apple = `https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=${encodeURIComponent(sim.activation_code)}`;
  return `<section class="grid2">
<div class="card center">
  <p class="label">${t('你的号码', 'Your number')}</p>
  <p class="number">${sim.phone_number ? esc(phone(sim.phone_number)) : '—'}</p>
  <p>${installed ? `<span class="badge ok">${t('已安装', 'Installed')}</span> ` : ''}${sim.voice_enabled
    ? `<span class="badge ok">${t('通话已开通', 'Calls enabled')}</span>`
    : `<span class="badge info">${t('通话开通中…', 'Enabling calls…')}</span>`}</p>
  <div class="qr ${installed ? 'used' : ''}">${qr}</div>
  <p class="hint">${installed
    ? t('此 eSIM 已安装到一台设备上，二维码不能再次使用。', 'This eSIM is installed on a device. The QR code cannot be used again.')
    : t('用手机相机扫描二维码安装', 'Scan with your phone camera to install')}</p>
</div>
<div class="card guide">
  <h3>${t('安装说明', 'How to install')}</h3>
  <ol>
    <li>${t('确保手机已连接 Wi-Fi 或其他网络。', 'Make sure your phone is online.')}</li>
    <li><b>iPhone</b>${t('：设置 → 蜂窝网络 → 添加 eSIM → 使用二维码。', ': Settings → Cellular → Add eSIM → Use QR Code.')} <a href="${esc(apple)}">${t('或在 iPhone 上点此安装', 'Or tap here on your iPhone')}</a></li>
    <li><b>Android</b>${t('：设置 → 网络和互联网 → SIM 卡 → 添加 eSIM。', ': Settings → Network & internet → SIMs → Add eSIM.')}</li>
    <li>${t('安装后开启该线路，并打开“数据漫游”。', 'Turn the line on and enable Data Roaming for it.')}</li>
  </ol>
  <details><summary>${t('无法扫码？手动输入', "Can't scan? Enter manually")}</summary>
  <dl class="kv"><dt>SM-DP+</dt><dd><code>${esc(smdp)}</code></dd><dt>${t('激活码', 'Activation code')}</dt><dd><code>${esc(code)}</code></dd></dl></details>
  <p class="hint">${t(`不支持短信 · 通话仅限美国 · 每周期数据上限 ${config.dataLimitMb} MB · 二维码只能安装一次`, `No SMS · US calling only · ${config.dataLimitMb} MB data cap per cycle · the QR code installs once`)}</p>
</div></section>`;
}

// ---- App ----
export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));
  app.use(express.urlencoded({ extended: false, limit: '20kb' }));

  const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);
  const secure = config.baseUrl.startsWith('https://');
  const setCookie = (res, name, value, maxAge) =>
    res.append('Set-Cookie', `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
  const gateValue = () => createHmac('sha256', SECRET).update('gate:' + config.sitePassword).digest('hex');

  // Simple in-memory limiter for password and code guesses.
  const hits = new Map();
  const limited = (key, max, windowMs) => {
    const t = Date.now();
    const list = (hits.get(key) || []).filter((x) => t - x < windowMs);
    list.push(t);
    hits.set(key, list);
    return list.length > max;
  };

  app.use(wrap(async (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' });
    const cookies = Object.fromEntries((req.headers.cookie || '').split(';').map((p) => p.trim().split('=').map(decodeURIComponent)).filter((p) => p.length === 2));
    if (['en', 'zh'].includes(req.query.lang)) { setCookie(res, 'lang', req.query.lang, 31536000); cookies.lang = req.query.lang; }
    req.lang = ['en', 'zh'].includes(cookies.lang) ? cookies.lang : (/^zh/i.test(req.headers['accept-language'] || 'zh') ? 'zh' : 'en');
    req.t = (zh, en) => (req.lang === 'en' ? en : zh);
    req.gated = !!config.sitePassword && safeEqual(cookies.gate || '', gateValue());
    const s = cookies.sid && await q.one('SELECT user_id FROM sessions WHERE id = ? AND expires_at > ?', sha(cookies.sid), now());
    req.user = s ? await q.one('SELECT * FROM users WHERE id = ?', s.user_id) : null;
    req.sid = cookies.sid;
    next();
  }));

  app.get('/healthz', (req, res) => res.json({ ok: true }));

  // QR image for the email. The token in the URL is the secret.
  app.get('/qr/:token.png', wrap(async (req, res, next) => {
    const sim = await q.one('SELECT activation_code FROM sims WHERE token = ?', req.params.token);
    if (!sim?.activation_code) return next();
    res.type('png').send(await QRCode.toBuffer(sim.activation_code, { width: 440, margin: 2 }));
  }));

  // ---- 1. Password wall ----
  const gatePage = (req, error = '') => page(req, {
    title: req.t('访问密码', 'Password'),
    body: card(`<h1>${req.t('请输入访问密码', 'Enter the site password')}</h1>
${config.sitePassword ? '' : `<p class="error">SITE_PASSWORD ${req.t('未设置，网站已关闭。', 'is not set. The site is closed.')}</p>`}
${error ? `<p class="error">${esc(error)}</p>` : ''}
<form method="post" action="/gate"><label for="pw">${req.t('密码', 'Password')}</label>
<input id="pw" name="password" type="password" required autofocus><button class="btn primary">${req.t('进入', 'Enter')}</button></form>`),
  });
  app.get('/gate', (req, res) => (req.gated ? res.redirect('/') : res.send(gatePage(req))));
  app.post('/gate', (req, res) => {
    if (limited(`gate:${req.ip}`, 10, 10 * 60_000)) return res.status(429).send(gatePage(req, req.t('尝试次数过多，请稍后再试。', 'Too many attempts. Try again later.')));
    if (!config.sitePassword || !safeEqual(sha(String(req.body.password || '')), sha(config.sitePassword))) {
      return res.status(401).send(gatePage(req, req.t('密码不正确。', 'Wrong password.')));
    }
    setCookie(res, 'gate', gateValue(), 30 * 86400);
    res.redirect('/');
  });
  app.use((req, res, next) => (req.gated ? next() : res.redirect('/gate')));

  // ---- 2. Sign in with an emailed code ----
  const loginPage = (req, { email = '', error = '' } = {}) => page(req, {
    title: req.t('登录', 'Sign in'),
    body: card(email
      ? `<h1>${req.t('输入验证码', 'Enter your code')}</h1>
<p>${req.t('6 位验证码已发送到', 'We sent a 6-digit code to')} <b>${esc(email)}</b>${req.t('，10 分钟内有效。', '. It is valid for 10 minutes.')}</p>
${error ? `<p class="error">${esc(error)}</p>` : ''}
<form method="post" action="/verify"><input type="hidden" name="email" value="${esc(email)}">
<label for="code">${req.t('验证码', 'Code')}</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required autofocus>
<button class="btn primary">${req.t('登录', 'Sign in')}</button></form>
<p class="hint"><a href="/login">${req.t('换一个邮箱', 'Use a different email')}</a></p>`
      : `<h1>${req.t('登录', 'Sign in')}</h1>
<p>${req.t(`输入邮箱，我们会发送验证码。新账户自带 ${usd(config.startBalance)} 余额。`, `Enter your email and we will send you a code. New accounts start with ${usd(config.startBalance)}.`)}</p>
${error ? `<p class="error">${esc(error)}</p>` : ''}
<form method="post" action="/login"><label for="email">${req.t('邮箱', 'Email')}</label>
<input id="email" name="email" type="email" autocomplete="email" required autofocus placeholder="you@example.com">
<button class="btn primary">${req.t('发送验证码', 'Send code')}</button></form>`),
  });

  app.get('/login', (req, res) => (req.user ? res.redirect('/') : res.send(loginPage(req))));

  app.post('/login', wrap(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) return res.status(400).send(loginPage(req, { error: req.t('请输入有效的邮箱。', 'Enter a valid email address.') }));
    if (limited(`send:${email}`, 3, 10 * 60_000) || limited(`send:${req.ip}`, 10, 10 * 60_000)) {
      return res.status(429).send(loginPage(req, { error: req.t('发送过于频繁，请稍后再试。', 'Too many codes requested. Try again later.') }));
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await q.run(`INSERT INTO login_codes (email, code_hash, expires_at, attempts) VALUES (?, ?, ?, 0)
           ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0`,
      email, sha(code), later(600));
    try {
      await sendEmail(email, `${code} — Nyquiste eSIM 验证码 / sign-in code`, mail(`
<p>你的验证码 / Your sign-in code:</p><p style="font-size:30px;font-weight:700;letter-spacing:6px;margin:8px 0">${code}</p>
<p style="font-size:13px;color:#647084">10 分钟内有效。如果不是你本人操作，忽略即可。<br>Valid for 10 minutes. If you did not request this, ignore this email.</p>`));
      if (!config.resendKey) console.log(`[login code] ${email}: ${code}`);
    } catch (err) {
      console.error('[email]', err.message);
      return res.status(502).send(loginPage(req, { error: req.t('验证码邮件发送失败，请稍后再试。', 'We could not send the email. Try again shortly.') }));
    }
    res.send(loginPage(req, { email }));
  }));

  app.post('/verify', wrap(async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const row = await q.one('SELECT * FROM login_codes WHERE email = ?', email);
    const bad = (msg) => res.status(401).send(loginPage(req, { email, error: msg }));
    if (!row || row.expires_at < now() || row.attempts >= 5) return bad(req.t('验证码已失效，请重新获取。', 'This code has expired. Request a new one.'));
    if (!safeEqual(sha(String(req.body.code || '').trim()), row.code_hash)) {
      await q.run('UPDATE login_codes SET attempts = attempts + 1 WHERE email = ?', email);
      return bad(req.t('验证码不正确。', 'Wrong code.'));
    }
    await q.run('DELETE FROM login_codes WHERE email = ?', email);
    // ---- 3. Every new account starts with the default balance ----
    await q.run('INSERT INTO users (email, balance_cents, created_at) VALUES (?, ?, ?) ON CONFLICT(email) DO NOTHING', email, config.startBalance, now());
    const user = await q.one('SELECT id FROM users WHERE email = ?', email);
    const sid = token(32);
    await q.run('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', sha(sid), user.id, later(30 * 86400));
    setCookie(res, 'sid', sid, 30 * 86400);
    res.redirect('/');
  }));

  app.post('/logout', wrap(async (req, res) => {
    if (req.sid) await q.run('DELETE FROM sessions WHERE id = ?', sha(req.sid));
    setCookie(res, 'sid', '', 0);
    res.redirect('/login');
  }));

  app.use((req, res, next) => (req.user ? next() : res.redirect('/login')));

  // ---- 4 + 5. Home: balance, "Get eSIM", QR codes ----
  app.get('/', async (req, res, next) => {
    try {
      const t = req.t;
      const sims = await q.all('SELECT * FROM sims WHERE user_id = ? ORDER BY id DESC', req.user.id);
      for (const s of sims) await refreshSim(s);
      const busy = sims.some((s) => s.status !== 'ready' && (running.has(s.id) || !s.error));
      const waiting = sims.some((s) => s.status === 'ready' && !s.voice_enabled);
      const canBuy = req.user.balance_cents >= config.price;
      const errors = {
        balance: t('余额不足。', 'Not enough balance.'),
        soldout: t('名额已满，暂时无法领取。', 'No eSIMs are available right now.'),
      };
      const cards = [];
      for (const s of sims) cards.push(await simCard(req, s));
      res.send(page(req, {
        title: t('我的 eSIM', 'My eSIM'), refresh: busy ? 3 : waiting ? 5 : 0,
        body: `${errors[req.query.e] ? `<p class="notice bad">${errors[req.query.e]}</p>` : ''}
<div class="card get">
  <div><p class="label">${t('余额', 'Balance')}</p><p class="big">${usd(req.user.balance_cents)}</p></div>
  ${canBuy ? `<form method="post" action="/esim" onsubmit="this.querySelector('button').disabled = true">
    <button class="btn primary">${t('领取 eSIM', 'Get eSIM')} · ${usd(config.price)}</button>
    <p class="hint">${t('美国号码 + 通话 + 数据', 'US number + calls + data')}</p>
  </form>` : sims.length ? '' : `<p class="hint">${t('余额不足，无法领取。', 'Your balance is too low to get an eSIM.')}</p>`}
</div>
${cards.join('')}`,
      }));
    } catch (err) { next(err); }
  });

  app.post('/esim', async (req, res, next) => {
    try {
      if ((await q.one('SELECT COUNT(*) n FROM sims')).n >= config.maxEsims) return res.redirect('/?e=soldout');
      // One conditional UPDATE, so a double click cannot spend the balance twice.
      const paid = await q.run('UPDATE users SET balance_cents = balance_cents - ? WHERE id = ? AND balance_cents >= ?', config.price, req.user.id, config.price);
      if (!paid.changes) return res.redirect('/?e=balance');
      const result = { id: (await q.run("INSERT INTO sims (token, user_id, status, created_at) VALUES (?, ?, 'pending', ?)", token(), req.user.id, now())).lastInsertRowid };
      provision(result.id); // runs in the background; the page shows progress
      res.redirect(303, '/');
    } catch (err) { next(err); }
  });

  app.post('/esim/:id/retry', async (req, res, next) => {
    try {
      const sim = await q.one("SELECT id FROM sims WHERE id = ? AND user_id = ? AND status = 'pending'", Number(req.params.id), req.user.id);
      if (sim) provision(sim.id);
      res.redirect(303, '/');
    } catch (err) { next(err); }
  });

  app.use((req, res) => res.status(404).send(page(req, { title: '404', body: card(`<h1>${req.t('页面不存在', 'Page not found')}</h1><a class="btn" href="/">${req.t('返回', 'Back')}</a>`) })));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error('[error]', req.method, req.path, err);
    res.status(500).send(page(req, { title: 'Error', body: card(`<h1>${req.t('出错了，请稍后再试。', 'Something went wrong. Please try again.')}</h1>`) }));
  });
  return app;
}

// Shared HTML helpers. Pages are plain template strings; every dynamic value
// goes through esc().
import QRCode from 'qrcode';
import { modes } from '../config.js';
import { fmt } from '../money.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Translator bound to a request: t('中文', 'English').
export const tr = (req) => (zh, en) => (req.lang === 'en' ? en : zh);

export const money = fmt;

export function phone(n) {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(n || '');
  return m ? `+1 (${m[1]}) ${m[2]}-${m[3]}` : (n || '—');
}

export function when(iso, lang = 'zh') {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(lang === 'en' ? 'en-US' : 'zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC';
}

export const qrSvg = (text) => QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
export const qrPng = (text) => QRCode.toBuffer(text, { width: 440, margin: 2, errorCorrectionLevel: 'M' });

const STATUS = {
  provisioning: ['开通中', 'Setting up', 'info'],
  active: ['正常', 'Active', 'ok'],
  data_capped: ['数据已达上限', 'Data cap reached', 'warn'],
  suspended: ['已停机', 'Suspended', 'bad'],
  failed: ['开通失败', 'Setup failed', 'bad'],
  pending_payment: ['待付款', 'Awaiting payment', 'muted'],
  queued: ['排队中', 'Queued', 'info'],
  running: ['执行中', 'Running', 'info'],
  done: ['完成', 'Done', 'ok'],
  cancelled: ['已取消', 'Cancelled', 'muted'],
  paid: ['已付款', 'Paid', 'ok'],
  pending: ['待付款', 'Pending', 'muted'],
  sent: ['已发送', 'Sent', 'ok'],
  logged: ['仅记录', 'Logged only', 'muted'],
};

export function badge(status, lang = 'zh') {
  const s = STATUS[status] || [status, status, 'muted'];
  return `<span class="badge ${s[2]}">${esc(lang === 'en' ? s[1] : s[0])}</span>`;
}

export function usageBar(usedMb, limitMb, t) {
  const pct = limitMb ? Math.min(100, (usedMb / limitMb) * 100) : 0;
  const cls = pct >= 100 ? 'bad' : pct >= 80 ? 'warn' : '';
  return `<div class="usage">
  <div class="usage-head"><span>${t('本周期数据', 'Data this cycle')}</span><span><b>${usedMb.toFixed(1)}</b> / ${limitMb ?? '—'} MB</span></div>
  <div class="bar"><div class="fill ${cls}" style="width:${pct.toFixed(1)}%"></div></div>
</div>`;
}

export function layout(req, { title, body, refresh = 0, wide = false }) {
  const t = tr(req);
  const other = req.lang === 'en' ? 'zh' : 'en';
  const u = new URL(req.originalUrl, 'http://localhost');
  u.searchParams.set('lang', other);
  const langHref = u.pathname + u.search;
  const demo = modes.telnyx === 'mock' || modes.payments === 'mock'
    ? `<div class="demo">${t('演示模式：', 'Demo mode: ')}${[
        modes.telnyx === 'mock' ? t('Telnyx 为模拟', 'Telnyx is simulated') : '',
        modes.payments === 'mock' ? t('支付为模拟', 'payments are simulated') : '',
        modes.email === 'log' ? t('邮件只记录不发送', 'emails are logged, not sent') : '',
      ].filter(Boolean).join(t('，', ', '))}</div>`
    : '';
  return `<!doctype html>
<html lang="${req.lang === 'en' ? 'en' : 'zh-CN'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ''}
<title>${esc(title)} · Nyquiste eSIM</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
${demo}
<header class="top">
  <div class="wrap ${wide ? 'wide' : ''}">
    <a class="brand" href="/"><span class="mark"></span>Nyquiste eSIM</a>
    <nav>
      ${req.user
        ? `<a href="/account">${t('我的账户', 'My account')}</a>
           <form method="post" action="/logout" class="inline"><button class="link">${t('退出', 'Sign out')}</button></form>`
        : `<a href="/login">${t('登录', 'Sign in')}</a>`}
      <a href="${esc(langHref)}">${other === 'en' ? 'English' : '中文'}</a>
    </nav>
  </div>
</header>
<main class="wrap ${wide ? 'wide' : ''}">
${body}
</main>
<footer class="wrap ${wide ? 'wide' : ''}">
  <span>© Nyquiste</span>
  <span>${t('网络由 Telnyx 提供', 'Connectivity by Telnyx')}</span>
</footer>
</body>
</html>`;
}

// The service limits. Shown on the purchase page and again at checkout.
export function limits(t, limitMb) {
  return `<ul class="limits">
  <li><b>${t('不支持短信', 'No SMS')}</b>${t('：无法收发短信，收不到短信验证码。', ': this line cannot send or receive text messages, including verification codes.')}</li>
  <li><b>${t('号码由系统分配', 'Number is assigned')}</b>${t('：不能自选号码或区号。', ': you cannot choose the number or area code.')}</li>
  <li><b>${t('通话仅限美国', 'US calling only')}</b>${t('：只能拨打和接听美国号码。', ': calls to and from US numbers only.')}</li>
  <li><b>${t(`每周期数据上限 ${limitMb} MB`, `${limitMb} MB data cap per cycle`)}</b>${t('：达到上限后数据暂停，下个计费周期自动恢复，不能加购。', ': data pauses at the cap and resumes next billing cycle. It cannot be raised.')}</li>
  <li><b>${t('预付余额', 'Prepaid balance')}</b>${t('：按实际用量扣费，余额用完自动停机，充值后自动恢复。', ': usage is deducted as you go. The line is suspended at zero and resumes when you top up.')}</li>
</ul>`;
}

export function installGuide(t, code) {
  const [, smdp = '', matching = ''] = String(code || '').split('$');
  const apple = `https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=${encodeURIComponent(code || '')}`;
  return `<div class="guide">
  <h3>${t('安装说明', 'How to install')}</h3>
  <ol>
    <li>${t('确保手机已连接 Wi-Fi 或其他网络。', 'Make sure your phone is online (Wi-Fi or another connection).')}</li>
    <li><b>iPhone</b>${t('：设置 → 蜂窝网络 → 添加 eSIM → 使用二维码。', ': Settings → Cellular → Add eSIM → Use QR Code.')}
      <a href="${esc(apple)}">${t('或在 iPhone 上点此直接安装', 'Or tap here on your iPhone to install directly')}</a></li>
    <li><b>Android</b>${t('：设置 → 网络和互联网 → SIM 卡 → 添加 eSIM → 扫描二维码。', ': Settings → Network & internet → SIMs → Add eSIM → Scan QR code.')}</li>
    <li>${t('安装后开启该线路，并打开“数据漫游”。', 'After installing, turn the line on and enable Data Roaming for it.')}</li>
  </ol>
  <details>
    <summary>${t('无法扫码？手动输入', "Can't scan? Enter details manually")}</summary>
    <dl class="kv">
      <dt>${t('SM-DP+ 地址', 'SM-DP+ address')}</dt><dd><code>${esc(smdp)}</code></dd>
      <dt>${t('激活码', 'Activation code')}</dt><dd><code>${esc(matching)}</code></dd>
      <dt>${t('完整字符串', 'Full string')}</dt><dd><code>${esc(code)}</code></dd>
    </dl>
  </details>
  <p class="hint">${t('每个二维码只能安装一次，请勿在安装后删除 eSIM。', 'Each QR code installs once. Do not delete the eSIM after installing it.')}</p>
</div>`;
}

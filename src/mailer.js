// Transactional email. With RESEND_API_KEY set, mail goes out through Resend;
// otherwise it is only stored in the `emails` table (visible in /admin/emails).
// Emails are bilingual (中文 + English) so no per-user language is needed.
import { config } from './config.js';
import { q, now } from './db.js';
import { fmt } from './money.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function wrap(inner) {
  return `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#1c2430;line-height:1.6">
<div style="font-weight:700;font-size:18px;margin-bottom:16px">Nyquiste eSIM</div>
${inner}
<hr style="border:none;border-top:1px solid #e3e7ee;margin:28px 0 12px">
<div style="font-size:12px;color:#6b7686">Nyquiste eSIM Store · <a href="${config.baseUrl}/account" style="color:#6b7686">${config.baseUrl}/account</a></div>
</div>`;
}

const button = (href, label) =>
  `<p><a href="${esc(href)}" style="display:inline-block;background:#1f5eff;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">${esc(label)}</a></p>`;

export async function sendEmail({ to, kind, subject, html }) {
  const id = q.run('INSERT INTO emails (to_email, kind, subject, html, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    to, kind, subject, html, 'logged', now()).lastInsertRowid;
  if (!config.resendKey) return { id, status: 'logged' };
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: config.mailFrom, to: [to], subject, html }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 300)}`);
    q.run("UPDATE emails SET status = 'sent', error = NULL WHERE id = ?", id);
    return { id, status: 'sent' };
  } catch (err) {
    q.run("UPDATE emails SET status = 'failed', error = ? WHERE id = ?", String(err.message), id);
    return { id, status: 'failed' };
  }
}

export async function resendEmail(id) {
  const e = q.one('SELECT * FROM emails WHERE id = ?', id);
  if (!e) return null;
  return sendEmail({ to: e.to_email, kind: e.kind, subject: e.subject, html: e.html });
}

export function sendOrderReady({ email, order, sim }) {
  const url = `${config.baseUrl}/o/${order.token}`;
  return sendEmail({
    to: email,
    kind: 'order_ready',
    subject: `你的 eSIM 已就绪 / Your eSIM is ready — ${sim.phone_number}`,
    html: wrap(`
<p>你的美国 eSIM 已开通。<br>Your US eSIM is ready.</p>
<p style="font-size:20px;font-weight:700;margin:8px 0">${esc(sim.phone_number)}</p>
<p>用手机相机扫描下方二维码安装（需要联网）。<br>Scan this QR code with your phone camera to install (requires an internet connection).</p>
<p><img src="${url}/qr.png" width="220" height="220" alt="eSIM QR code" style="border:1px solid #e3e7ee;border-radius:8px"></p>
<p style="font-size:13px;color:#6b7686">看不到二维码？打开订单页，或手动输入激活码：<br>Can't see the QR code? Open your order page, or enter the activation code manually:<br>
<code style="word-break:break-all">${esc(sim.activation_code)}</code></p>
${button(url, '查看订单 / View order')}
<p style="font-size:13px;color:#6b7686">订单 #${order.id} · 已付 ${fmt(order.total_micros)}（开通费 ${fmt(order.activation_fee_micros)} + 余额 ${fmt(order.topup_micros)}）<br>
Order #${order.id} · Paid ${fmt(order.total_micros)} (activation ${fmt(order.activation_fee_micros)} + balance ${fmt(order.topup_micros)})</p>
<p style="font-size:13px;color:#6b7686">每个计费周期数据上限 100 MB；通话仅限美国；不支持短信。<br>100 MB data cap per billing cycle. US calling only. SMS is not supported.</p>`),
  });
}

export function sendLowBalance({ email, balanceMicros, suspended }) {
  const head = suspended
    ? `<p><b>余额已用完，你的 eSIM 已停机。</b>充值后会自动恢复。<br><b>Your balance has run out and your eSIM is suspended.</b> It resumes automatically after you top up.</p>`
    : `<p>余额不足，用完后 eSIM 将自动停机。<br>Your balance is running low. Your eSIM will be suspended when it reaches zero.</p>`;
  return sendEmail({
    to: email,
    kind: suspended ? 'suspended' : 'low_balance',
    subject: suspended ? 'eSIM 已停机，请充值 / eSIM suspended — top up to resume' : '余额不足提醒 / Low balance',
    html: wrap(`${head}
<p>当前余额 / Current balance: <b>${fmt(balanceMicros)}</b></p>
${button(`${config.baseUrl}/account`, '去充值 / Top up')}`),
  });
}

export function sendDataCap({ email, sim, limitMb }) {
  return sendEmail({
    to: email,
    kind: 'data_cap',
    subject: `本周期数据已达 ${limitMb} MB 上限 / Data cap reached`,
    html: wrap(`
<p>号码 ${esc(sim.phone_number)} 本计费周期的数据用量已达到 ${limitMb} MB 上限，数据已暂停，下个周期自动恢复。通话不受影响。<br>
${esc(sim.phone_number)} has reached the ${limitMb} MB data cap for this billing cycle. Data is paused and resumes automatically next cycle. Calls are not affected.</p>
${button(`${config.baseUrl}/account`, '查看用量 / View usage')}`),
  });
}

export function sendLoginLink({ email, url }) {
  return sendEmail({
    to: email,
    kind: 'login',
    subject: '登录链接 / Your sign-in link',
    html: wrap(`
<p>点击下方按钮登录，链接 15 分钟内有效。<br>Use the button below to sign in. The link is valid for 15 minutes.</p>
${button(url, '登录 / Sign in')}
<p style="font-size:13px;color:#6b7686">如果不是你本人操作，忽略这封邮件即可。<br>If you didn't request this, you can ignore this email.</p>`),
  });
}

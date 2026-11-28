// Customers sign in with an emailed one-time link (no passwords).
// The admin panel uses a single shared password from ADMIN_PASSWORD.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { q, now, inSeconds, randomToken, secret } from './db.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function setCookie(res, name, value, maxAgeSec) {
  const attrs = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (config.baseUrl.startsWith('https://')) attrs.push('Secure');
  res.append('Set-Cookie', attrs.join('; '));
}

export const normalizeEmail = (s) => String(s || '').trim().toLowerCase();
export const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) && s.length <= 254;

export function findOrCreateUser(email) {
  q.run('INSERT INTO users (email, created_at) VALUES (?, ?) ON CONFLICT(email) DO NOTHING', email, now());
  return q.one('SELECT * FROM users WHERE email = ?', email);
}

export function createLoginLink(userId) {
  const token = randomToken(32);
  q.run('INSERT INTO login_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)', sha(token), userId, inSeconds(15 * 60));
  return `${config.baseUrl}/auth/${token}`;
}

export function consumeLoginToken(token) {
  const row = q.one('SELECT * FROM login_tokens WHERE token_hash = ?', sha(token));
  if (!row || row.used_at || row.expires_at < now()) return null;
  q.run('UPDATE login_tokens SET used_at = ? WHERE token_hash = ?', now(), row.token_hash);
  return row.user_id;
}

const SESSION_DAYS = 30;
export function startSession(res, userId) {
  const id = randomToken(32);
  q.run('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', sha(id), userId, inSeconds(SESSION_DAYS * 86400));
  setCookie(res, 'sid', id, SESSION_DAYS * 86400);
}

export function endSession(req, res) {
  const sid = parseCookies(req).sid;
  if (sid) q.run('DELETE FROM sessions WHERE id = ?', sha(sid));
  setCookie(res, 'sid', '', 0);
}

// Express middleware: attaches req.user (or null), req.lang and req.isAdmin.
export function context(req, res, next) {
  const cookies = parseCookies(req);
  req.user = null;
  if (cookies.sid) {
    const s = q.one('SELECT user_id FROM sessions WHERE id = ? AND expires_at > ?', sha(cookies.sid), now());
    if (s) req.user = q.one('SELECT * FROM users WHERE id = ?', s.user_id);
  }
  if (req.query.lang === 'en' || req.query.lang === 'zh') {
    setCookie(res, 'lang', req.query.lang, 365 * 86400);
    req.lang = req.query.lang;
  } else if (cookies.lang === 'en' || cookies.lang === 'zh') {
    req.lang = cookies.lang;
  } else {
    req.lang = /^zh/i.test(req.headers['accept-language'] || 'zh') ? 'zh' : 'en';
  }
  req.isAdmin = !!config.adminPassword && safeEqual(cookies.adm || '', adminCookieValue());
  next();
}

export function requireUser(req, res, next) {
  if (!req.user) return res.redirect('/login');
  next();
}

const adminCookieValue = () => createHmac('sha256', secret()).update('admin:' + config.adminPassword).digest('hex');

function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function adminLogin(res, password) {
  if (!config.adminPassword || !safeEqual(sha(password), sha(config.adminPassword))) return false;
  setCookie(res, 'adm', adminCookieValue(), 7 * 86400);
  return true;
}

export function requireAdmin(req, res, next) {
  if (!req.isAdmin) return res.redirect('/admin/login');
  next();
}

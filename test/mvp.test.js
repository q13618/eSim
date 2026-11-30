// Drives the real HTTP app against the Telnyx simulator.
process.env.DATABASE_URL = ':memory:';
process.env.TELNYX_API_KEY = '';
process.env.RESEND_API_KEY = '';
process.env.SITE_PASSWORD = 'letmein';
process.env.MAX_ESIMS = '3';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { createApp, outbox } = await import('../src/app.js');
const { q } = await import('../src/db.js');
const { telnyx } = await import('../src/telnyx.js');

let server, base;
before(() => new Promise((r) => { server = createApp().listen(0, () => { base = `http://localhost:${server.address().port}`; r(); }); }));
after(() => server.close());

// Minimal cookie-carrying client.
function client() {
  const jar = new Map();
  return async (path, form) => {
    const res = await fetch(base + path, {
      method: form ? 'POST' : 'GET', redirect: 'manual',
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: form ? new URLSearchParams(form) : undefined,
    });
    for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); jar.set(k, v); }
    return { status: res.status, location: res.headers.get('location'), text: await res.text() };
  };
}

async function signIn(http, email) {
  await http('/gate', { password: 'letmein' });
  await http('/login', { email });
  const code = /(\d{6})/.exec(outbox.filter((m) => m.to === email).at(-1).subject)[1];
  return http('/verify', { email, code });
}

test('everything is behind the password wall', async () => {
  const http = client();
  assert.equal((await http('/')).location, '/gate');
  assert.equal((await http('/login')).location, '/gate');
  assert.equal((await http('/gate', { password: 'nope' })).status, 401);
  assert.equal((await http('/gate', { password: 'letmein' })).location, '/');
  assert.equal((await http('/')).location, '/login');
});

test('a wrong code does not sign in', async () => {
  const http = client();
  await http('/gate', { password: 'letmein' });
  await http('/login', { email: 'x@example.com' });
  assert.equal((await http('/verify', { email: 'x@example.com', code: '000000x' })).status, 401);
  assert.equal((await http('/')).location, '/login');
});

test('sign in, start with $8.88, get an eSIM, see the QR and get the email', async () => {
  const http = client();
  assert.equal((await signIn(http, 'a@example.com')).location, '/');
  let home = await http('/');
  assert.match(home.text, /\$8\.88/);

  assert.equal((await http('/esim', {})).status, 303);
  const sim = await q.one('SELECT s.* FROM sims s JOIN users u ON u.id = s.user_id WHERE u.email = ?', 'a@example.com');
  assert.equal(sim.status, 'ready');
  assert.match(sim.activation_code, /^LPA:1\$/);
  assert.equal((await q.one("SELECT balance_cents FROM users WHERE email = 'a@example.com'")).balance_cents, 0);

  home = await http('/');
  assert.match(home.text, /<svg/, 'QR code is on the page');
  assert.match(home.text, /disabled/, 'no balance left for a second eSIM');
  const ready = outbox.filter((m) => m.to === 'a@example.com' && m.html.includes(`/qr/${sim.token}.png`));
  assert.equal(ready.length, 1, 'one notification email with the QR image');

  // The QR image in the email loads without any cookie.
  const png = await fetch(`${base}/qr/${sim.token}.png`);
  assert.equal(png.headers.get('content-type'), 'image/png');

  await http('/'); // number arrives a moment later
  assert.match((await http('/')).text, /\+1 \(580\)/);

  // A second attempt is refused and nothing more is bought.
  assert.equal((await http('/esim', {})).location, '/?e=balance');
  assert.equal(telnyx.count(), 1);
});

test('a failed setup is charged once and retry does not buy a second eSIM', async () => {
  const http = client();
  await signIn(http, 'b@example.com');
  const before = telnyx.count();
  telnyx.failNext = 1; // purchase fails
  await http('/esim', {});
  let sim = await q.one('SELECT s.* FROM sims s JOIN users u ON u.id = s.user_id WHERE u.email = ?', 'b@example.com');
  assert.equal(sim.status, 'pending');
  assert.match((await http('/')).text, /retry/);

  telnyx.failNext = 1; // purchase works, data limit fails
  await http(`/esim/${sim.id}/retry`, {});
  await http(`/esim/${sim.id}/retry`, {});
  sim = await q.one('SELECT * FROM sims WHERE id = ?', sim.id);
  assert.equal(sim.status, 'ready');
  assert.equal(telnyx.count(), before + 1);
  assert.equal((await q.one("SELECT balance_cents FROM users WHERE email = 'b@example.com'")).balance_cents, 0);
});

test('the site-wide eSIM cap stops further purchases without charging', async () => {
  const http = client();
  await signIn(http, 'c@example.com');
  await http('/esim', {}); // third and last allowed
  const http2 = client();
  await signIn(http2, 'd@example.com');
  assert.equal((await http2('/esim', {})).location, '/?e=soldout');
  assert.equal((await q.one("SELECT balance_cents FROM users WHERE email = 'd@example.com'")).balance_cents, 888);
});

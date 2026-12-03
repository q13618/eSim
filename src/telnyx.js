// Telnyx v2 client. Without TELNYX_API_KEY a small in-memory simulator is used
// so the site can be tried locally without buying real eSIMs.
import { randomUUID } from 'node:crypto';

const KEY = process.env.TELNYX_API_KEY || '';
const BASE = 'https://api.telnyx.com/v2';

async function request(method, path, { query, body } = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query || {})) url.searchParams.append(k, v);
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
  if (!res.ok) {
    const detail = json?.errors?.map((e) => e.detail || e.title).join('; ') || text.slice(0, 300);
    throw Object.assign(new Error(`Telnyx ${method} ${path} → ${res.status}: ${detail}`), { status: res.status });
  }
  return json;
}

const map = (d) => ({ id: d.id, iccid: d.iccid, msisdn: d.msisdn || null, voiceEnabled: !!d.voice_enabled, installStatus: d.esim_installation_status || null });

const live = {
  mode: 'live',
  async purchaseEsim(tag) {
    const body = { amount: 1, tags: [tag] };
    if (process.env.TELNYX_SIM_CARD_GROUP_ID) body.sim_card_group_id = process.env.TELNYX_SIM_CARD_GROUP_ID;
    return map((await request('POST', '/actions/purchase/esims', { body })).data[0]);
  },
  // Lets a retry find an eSIM that was bought just before a crash, instead of buying again.
  async findSimByTag(tag) {
    const res = await request('GET', '/sim_cards', { query: { 'filter[tags][]': tag, 'page[size]': 5 } });
    const hit = (res.data || []).find((s) => (s.tags || []).includes(tag));
    return hit ? map(hit) : null;
  },
  async getSim(id) {
    return map((await request('GET', `/sim_cards/${id}`)).data);
  },
  async setDataLimit(id, mb) {
    await request('PATCH', `/sim_cards/${id}`, { body: { data_limit: { amount: String(mb), unit: 'MB' } } });
  },
  async getActivationCode(id) {
    const code = (await request('GET', `/sim_cards/${id}/activation_code`)).data?.activation_code;
    if (!code) throw Object.assign(new Error('Telnyx has not issued the activation code yet'), { status: 409 });
    return code;
  },
  async enableVoice(id) {
    const cid = process.env.TELNYX_MOBILE_VOICE_CONNECTION_ID;
    await request('POST', `/sim_cards/${id}/actions/enable_voice`, { body: cid ? { connection_id: cid } : undefined });
  },
};

const sims = new Map();
const mock = {
  mode: 'mock',
  failNext: 0, // tests set this to make the next calls fail
  fail() { if (this.failNext > 0) { this.failNext--; throw new Error('Mock Telnyx: simulated failure'); } },
  async purchaseEsim(tag) {
    this.fail();
    const sim = { id: randomUUID(), iccid: '8931121000000' + String(Math.random()).slice(2, 9), tag, msisdn: '+1580' + String(Math.random()).slice(2, 9), voiceEnabled: false, polls: 0 }; // the number comes with the eSIM
    sims.set(sim.id, sim);
    return map(sim);
  },
  async findSimByTag(tag) {
    const hit = [...sims.values()].find((s) => s.tag === tag);
    return hit ? map(hit) : null;
  },
  async getSim(id) {
    const sim = sims.get(id);
    // Voice comes up a moment after it is requested, like upstream.
    if (sim.voicePending && ++sim.polls >= 2) {
      Object.assign(sim, { voicePending: false, voiceEnabled: true });
    }
    return { id: sim.id, iccid: sim.iccid, msisdn: sim.msisdn, voiceEnabled: sim.voiceEnabled, installStatus: 'released' };
  },
  async setDataLimit(id, mb) { this.fail(); sims.get(id).limit = mb; },
  async getActivationCode(id) { this.fail(); return `LPA:1$mock.sm-dp.example.com$${id.replace(/-/g, '').slice(0, 20).toUpperCase()}`; },
  async enableVoice(id) { this.fail(); sims.get(id).voicePending = true; },
  count: () => sims.size,
};

export const telnyx = KEY ? live : mock;

// Thin client over the Telnyx v2 REST API. Paths and response shapes were
// checked against the API reference and a live account on 2026-11-28:
//   POST  /actions/purchase/esims
//   PATCH /sim_cards/{id}                      (data_limit: {amount, unit})
//   GET   /sim_cards/{id}/activation_code
//   POST  /sim_cards/{id}/actions/enable_voice (async SIM card action)
//   POST  /sim_cards/{id}/actions/{enable|disable}
//   GET   /sim_cards/{id}                      (msisdn, voice_enabled, current_billing_period_consumed_data)
//   GET   /mobile_phone_numbers                (phone_number, sim_card_id)
//   GET   /detail_records?filter[record_type]=sip-trunking   (mobile voice CDRs)
import { config } from '../config.js';

const BASE = 'https://api.telnyx.com/v2';

async function request(method, path, { query, body } = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query || {})) url.searchParams.append(k, v);
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${config.telnyxKey}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
  if (!res.ok) {
    const detail = json?.errors?.map((e) => e.detail || e.title).join('; ') || text.slice(0, 300);
    const err = new Error(`Telnyx ${method} ${path} → ${res.status}: ${detail}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

function toMb(amountObj) {
  if (!amountObj) return 0;
  const n = Number(amountObj.amount) || 0;
  return amountObj.unit === 'GB' ? n * 1024 : n;
}

function mapSim(d) {
  return {
    id: d.id,
    iccid: d.iccid,
    status: d.status?.value,
    msisdn: d.msisdn || null,
    voiceEnabled: !!d.voice_enabled,
    consumedMb: toMb(d.current_billing_period_consumed_data),
    installStatus: d.esim_installation_status || null,
  };
}

export const live = {
  mode: 'live',

  async purchaseEsim({ tags }) {
    const body = { amount: 1, tags };
    if (config.telnyxSimGroupId) body.sim_card_group_id = config.telnyxSimGroupId;
    const res = await request('POST', '/actions/purchase/esims', { body });
    return mapSim(res.data[0]);
  },

  // Used to make the purchase step idempotent across crashes.
  async findSimByTag(tag) {
    const res = await request('GET', '/sim_cards', { query: { 'filter[tags][]': tag, 'page[size]': 5 } });
    const hit = (res.data || []).find((s) => (s.tags || []).includes(tag));
    return hit ? mapSim(hit) : null;
  },

  async getSim(id) {
    const res = await request('GET', `/sim_cards/${id}`);
    return mapSim(res.data);
  },

  async setDataLimit(id, mb) {
    await request('PATCH', `/sim_cards/${id}`, { body: { data_limit: { amount: String(mb), unit: 'MB' } } });
  },

  async getActivationCode(id) {
    const res = await request('GET', `/sim_cards/${id}/activation_code`);
    const code = res.data?.activation_code;
    if (!code) throw new Error('Telnyx returned no activation code yet');
    return code;
  },

  async enableVoice(id) {
    const body = config.telnyxConnectionId ? { connection_id: config.telnyxConnectionId } : undefined;
    await request('POST', `/sim_cards/${id}/actions/enable_voice`, { body });
  },

  async findNumberForSim(id) {
    for (let page = 1; page <= 20; page++) {
      const res = await request('GET', '/mobile_phone_numbers', { query: { 'page[number]': page, 'page[size]': 100 } });
      const hit = (res.data || []).find((n) => n.sim_card_id === id);
      if (hit) return hit.phone_number;
      if (page >= (res.meta?.total_pages || 1)) break;
    }
    return null;
  },

  async disableSim(id) {
    await request('POST', `/sim_cards/${id}/actions/disable`);
  },

  async enableSim(id) {
    await request('POST', `/sim_cards/${id}/actions/enable`);
  },

  // Voice CDRs for the last few days, newest first. Callers dedupe by id.
  async listVoiceRecords({ days = 3 } = {}) {
    const out = [];
    for (let page = 1; page <= 40; page++) {
      const query = {
        'filter[record_type]': 'sip-trunking',
        'filter[date_range]': `last_${days}_days`,
        'page[number]': page,
        'page[size]': 50,
        sort: '-started_at',
      };
      if (config.telnyxConnectionId) query['filter[connection_id]'] = config.telnyxConnectionId;
      const res = await request('GET', '/detail_records', { query });
      for (const r of res.data || []) {
        out.push({
          id: r.id,
          direction: r.direction,
          from: r.cli || r.caller_number,
          to: r.cld || r.dest_number,
          startedAt: r.started_at,
          durationSec: Number(r.call_sec) || 0,
          billedSec: Number(r.billed_sec) || 0,
          cost: r.cost != null && r.cost !== '' ? Number(r.cost) : null,
        });
      }
      if (page >= (res.meta?.total_pages || 1)) break;
    }
    return out;
  },
};

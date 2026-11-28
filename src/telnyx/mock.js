// In-database Telnyx simulator, used whenever TELNYX_API_KEY is not set.
// It mirrors the live client's interface and adds simulate*() helpers that the
// admin panel uses to generate data usage and calls.
import { randomUUID } from 'node:crypto';
import { q, now } from '../db.js';

const load = (kind, id) => {
  const row = q.one('SELECT data FROM mock_telnyx WHERE kind = ? AND id = ?', kind, id);
  return row ? JSON.parse(row.data) : null;
};
const save = (kind, id, data) =>
  q.run('INSERT INTO mock_telnyx (kind, id, data) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data', kind, id, JSON.stringify(data));
const allOf = (kind) => q.all('SELECT data FROM mock_telnyx WHERE kind = ?', kind).map((r) => JSON.parse(r.data));

const digits = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');

function need(id) {
  const sim = load('sim', id);
  if (!sim) throw Object.assign(new Error(`Mock Telnyx: SIM ${id} not found`), { status: 404 });
  return sim;
}

const view = (s) => ({
  id: s.id, iccid: s.iccid, status: s.status, msisdn: s.msisdn, voiceEnabled: s.voiceEnabled,
  consumedMb: s.consumedMb, installStatus: s.installStatus,
});

export const mock = {
  mode: 'mock',
  // Tests set this to make the next N calls fail.
  failNext: 0,
  _maybeFail() {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('Mock Telnyx: simulated upstream failure');
    }
  },

  async purchaseEsim({ tags }) {
    this._maybeFail();
    const sim = {
      id: randomUUID(), iccid: '8931121000000' + digits(7), status: 'enabled', tags,
      msisdn: null, voiceEnabled: false, voicePolls: 0, consumedMb: 0, dataLimitMb: null,
      installStatus: 'released', createdAt: now(),
    };
    save('sim', sim.id, sim);
    return view(sim);
  },

  async findSimByTag(tag) {
    const hit = allOf('sim').find((s) => (s.tags || []).includes(tag));
    return hit ? view(hit) : null;
  },

  async getSim(id) {
    this._maybeFail();
    const sim = need(id);
    // Voice enablement is asynchronous upstream; complete it on the second poll.
    if (sim.voicePending) {
      sim.voicePolls++;
      if (sim.voicePolls >= 2) {
        sim.voicePending = false;
        sim.voiceEnabled = true;
        sim.msisdn = '+1580' + digits(7);
      }
      save('sim', id, sim);
    }
    return view(sim);
  },

  async setDataLimit(id, mb) {
    this._maybeFail();
    const sim = need(id);
    sim.dataLimitMb = mb;
    save('sim', id, sim);
  },

  async getActivationCode(id) {
    this._maybeFail();
    need(id);
    return `LPA:1$mock.sm-dp.example.com$${id.replace(/-/g, '').slice(0, 20).toUpperCase()}`;
  },

  async enableVoice(id) {
    this._maybeFail();
    const sim = need(id);
    if (!sim.voiceEnabled) sim.voicePending = true;
    save('sim', id, sim);
  },

  async findNumberForSim(id) {
    return need(id).msisdn;
  },

  async disableSim(id) {
    this._maybeFail();
    const sim = need(id);
    sim.status = 'disabled';
    save('sim', id, sim);
  },

  async enableSim(id) {
    this._maybeFail();
    const sim = need(id);
    sim.status = sim.dataLimitMb != null && sim.consumedMb >= sim.dataLimitMb ? 'data_limit_exceeded' : 'enabled';
    save('sim', id, sim);
  },

  async listVoiceRecords() {
    this._maybeFail();
    return allOf('call');
  },

  // ---- Simulation helpers (mock only) ----
  simulateData(id, mb) {
    const sim = need(id);
    if (sim.status !== 'enabled') return { ok: false, reason: `SIM is ${sim.status}` };
    const room = sim.dataLimitMb != null ? Math.max(0, sim.dataLimitMb - sim.consumedMb) : mb;
    sim.consumedMb = Number((sim.consumedMb + Math.min(mb, room)).toFixed(6));
    sim.installStatus = 'installed';
    if (sim.dataLimitMb != null && sim.consumedMb >= sim.dataLimitMb) sim.status = 'data_limit_exceeded';
    save('sim', id, sim);
    return { ok: true };
  },

  simulateCall(id, seconds, direction = 'outbound') {
    const sim = need(id);
    if (sim.status === 'disabled') return { ok: false, reason: 'SIM is disabled' };
    if (!sim.msisdn) return { ok: false, reason: 'SIM has no number yet' };
    const other = '+1425' + digits(7);
    const billedSec = Math.ceil(seconds / 60) * 60;
    const call = {
      id: randomUUID(), direction,
      from: direction === 'outbound' ? sim.msisdn : other,
      to: direction === 'outbound' ? other : sim.msisdn,
      startedAt: now(), durationSec: seconds, billedSec, cost: (billedSec / 60) * 0.01,
    };
    save('call', call.id, call);
    return { ok: true };
  },

  simulateNewCycle(id) {
    const sim = need(id);
    sim.consumedMb = 0;
    if (sim.status === 'data_limit_exceeded') sim.status = 'enabled';
    save('sim', id, sim);
  },
};

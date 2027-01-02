import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  sanitizePower, estimateKwh, recordPower, handlePowerReport,
  handlePowerHistory, handleExtrasReport, ensureExtrasTables
} from '../src/handlers/extras.js';

function makeDb() {
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    prepare(sql) {
      let binds = [];
      return {
        bind(...args) { binds = args; return this; },
        async run() {
          const res = sqlite.prepare(sql).run(...binds);
          return { meta: { changes: Number(res.changes) } };
        },
        async first() { return sqlite.prepare(sql).get(...binds) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...binds) }; }
      };
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    }
  };
  return { db, sqlite };
}

const { db, sqlite } = makeDb();
sqlite.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)`);
sqlite.exec(`CREATE TABLE servers (id TEXT PRIMARY KEY, name TEXT)`);
sqlite.exec(`INSERT INTO servers VALUES ('srv1', 'Server Rumah Wafy')`);
const env = { DB: db, API_SECRET: 'agent-secret' };
const sys = { is_public: 'true' };
const req = (path, { method = 'GET', body, headers = {} } = {}) => new Request(`https://monitor.test${path}`, {
  method,
  headers: { 'Content-Type': 'application/json', ...headers },
  body: body === undefined ? undefined : JSON.stringify(body)
});

test('sanitizePower clamps and rejects junk', () => {
  assert.equal(sanitizePower(null), null);
  assert.equal(sanitizePower({}), null);
  const p = sanitizePower({ power_w: 58.8, voltage_v: 201.9, current_ma: 424, switch_on: true, online: true, plug_name: 'server' });
  assert.equal(p.power_w, 58.8);
  assert.equal(p.voltage_v, 201.9);
  assert.equal(sanitizePower({ power_w: 999999 }).power_w, 10000);
});

test('estimateKwh integrates avg watts over covered time only', () => {
  assert.equal(estimateKwh(60, 1440, 24), 1.44);
  assert.equal(estimateKwh(60, 60, 24), 0.06); // sparse data, no inflation
  assert.equal(estimateKwh(null, 10, 24), null);
});

test('power report auth: body secret or bearer, else 401', async () => {
  await ensureExtrasTables(db);
  const bad = await handlePowerReport(req('/api/power/report', {
    method: 'POST', body: { id: 'srv1', power: { power_w: 50 } }
  }), env);
  assert.equal(bad.status, 401);
  const ok = await handlePowerReport(req('/api/power/report', {
    method: 'POST', headers: { Authorization: 'Bearer agent-secret' },
    body: { id: 'srv1', power: { power_w: 58.8, voltage_v: 201.9, current_ma: 424, switch_on: true, online: true, plug_name: 'server' } }
  }), env);
  assert.equal(ok.status, 200);
});

test('history: no D1 power_history rows, legacy fallback read, summary', async () => {
  const now = Date.now();
  await recordPower(db, 'srv1', { power_w: 60, voltage_v: 220, online: true, switch_on: true }, now);
  await recordPower(db, 'srv1', { power_w: 61, voltage_v: 220, online: true, switch_on: true }, now + 10000);
  const n = sqlite.prepare('SELECT COUNT(*) n FROM power_history WHERE server_id=?').get('srv1').n;
  assert.equal(n, 0); // detail points live at home now
  sqlite.prepare(`INSERT INTO power_history(server_id,ts,power_w,voltage_v,current_ma,switch_on,online)
    VALUES('srv1',?,60,220,300,1,1)`).run(now); // legacy row = fallback source
  const res = await handlePowerHistory(req('/api/power/history?server_id=srv1&hours=24'), env, sys);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.points.length >= 1);
  assert.equal(body.source, 'd1-fallback');
  assert.equal(res.headers.get('x-history-source'), 'd1-fallback');
  assert.equal(body.latest.plug_name, 'server');
  assert.ok('kwh_24h' in body.summary && 'cost_30d_idr' in body.summary);
});


test('agent path: light extras report carries power (30s cadence)', async () => {
  await ensureExtrasTables(db);
  sqlite.exec(`INSERT OR REPLACE INTO server_extras(server_id,data,updated_at) VALUES('srv1','{}',0)`);
  const res = await handleExtrasReport(req('/api/extras/report', {
    method: 'POST', body: { id: 'srv1', secret: 'agent-secret', light: true, containers: [],
      power: { power_w: 42.5, voltage_v: 200.1, current_ma: 300, switch_on: true, online: true, plug_name: 'server', source: 'tuya-agent' } }
  }), env);
  assert.equal(res.status, 200);
  const hist = await (await handlePowerHistory(req('/api/power/history?server_id=srv1&hours=3'), env, sys)).json();
  assert.equal(hist.latest.source, 'tuya-agent');
  assert.equal(hist.latest.power_w, 42.5);
});

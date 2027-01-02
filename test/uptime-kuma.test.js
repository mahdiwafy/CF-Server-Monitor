import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  validateMonitorInput, parseExpectedStatus, jsonPathGet,
  renderMonitorMessage, certWarnThreshold, checkMonitor,
} from '../src/services/uptimeMonitors.js';
import { normalizeTuyaKey } from '../src/services/tuya-power.js';
import {
  ensureExtrasTables, handleMonitorsAPI, handleMonitorPush,
  handleMaintenanceAPI, handleAnnouncementsAPI, handleStatusPage, runServiceChecks,
} from '../src/handlers/extras.js';

test('tuya key normalization adds sk-az prefix when missing', () => {
  assert.equal(normalizeTuyaKey('abc123'), 'sk-azabc123');
  assert.equal(normalizeTuyaKey('sk-azabc123'), 'sk-azabc123');
  assert.equal(normalizeTuyaKey(''), '');
});

test('validateMonitorInput per type', () => {
  assert.ok(validateMonitorInput({ name: 'a', type: 'http', url: 'https://x.test' }).value);
  assert.ok(validateMonitorInput({ name: 'a', type: 'http', url: 'x.test' }).error);
  const tcp = validateMonitorInput({ name: 'a', type: 'tcp', url: 'example.com:8443' }).value;
  assert.equal(tcp.url, 'example.com'); assert.equal(tcp.config.port, 8443);
  assert.ok(validateMonitorInput({ name: 'a', type: 'tcp', url: 'example.com' }).error);
  const dns = validateMonitorInput({ name: 'a', type: 'dns', url: 'example.com', config: { dns_type: 'mx' } }).value;
  assert.equal(dns.config.dns_type, 'MX');
  assert.ok(validateMonitorInput({ name: 'a', type: 'push' }).value);
  assert.ok(validateMonitorInput({ name: 'a', type: 'icmp', url: '1.1.1.1' }).error);
  assert.ok(validateMonitorInput({ name: 'a', type: 'http', url: 'https://x.test', config: { expected_status: 'abc' } }).error);
});

test('expected status + json path + template + cert threshold', () => {
  const p = parseExpectedStatus('200-299,401');
  assert.ok(p(204) && p(401) && !p(500));
  assert.equal(parseExpectedStatus(''), null);
  assert.equal(jsonPathGet({ a: { b: [{ c: 7 }] } }, '$.a.b[0].c'), 7);
  assert.equal(renderMonitorMessage('{name} {status}', { name: 'API', status: 'down' }), 'API down');
  assert.match(renderMonitorMessage('', { name: 'API', status: 'down', url: 'u', error: 'e' }), /DOWN/);
  assert.equal(certWarnThreshold(5, 14), 7);
  assert.equal(certWarnThreshold(40, 14), null);
});

test('checkMonitor http keyword invert + json', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ status: 'ok', err: 'none' }), { status: 200 });
  try {
    const base = { type: 'http', url: 'https://x.test', timeout_s: 5, keyword: '' };
    assert.ok((await checkMonitor({ ...base, config: JSON.stringify({ json_path: '$.status', json_expected: 'ok' }) })).ok);
    assert.ok(!(await checkMonitor({ ...base, keyword: 'err', config: JSON.stringify({ keyword_invert: true }) })).ok);
    assert.ok(!(await checkMonitor({ ...base, config: JSON.stringify({ expected_status: '201' }) })).ok);
  } finally { globalThis.fetch = orig; }
});

function makeDb() {
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    prepare(sql) {
      let binds = [];
      return {
        bind(...args) { binds = args; return this; },
        async run() { const r = sqlite.prepare(sql).run(...binds); return { meta: { changes: Number(r.changes) } }; },
        async first() { return sqlite.prepare(sql).get(...binds) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...binds) }; },
      };
    },
    async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
  };
  sqlite.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)`);
  sqlite.exec(`CREATE TABLE servers (id TEXT PRIMARY KEY, name TEXT)`);
  return { db, sqlite };
}

test('push heartbeat, maintenance, announcements, status page', async () => {
  const { db } = makeDb();
  const env = { DB: db, API_SECRET: 's' };
  await ensureExtrasTables(db);
  // Admin auth bypass: checkAuth needs JWT; instead insert push monitor directly.
  await db.prepare(`INSERT INTO service_monitors(id,name,url,type,interval_min,push_token,last_status)
    VALUES('m1','Cron','push','push',5,'abcdef0123456789','unknown')`).run();
  const req = (path, method = 'GET') => new Request(`https://monitor.test${path}`, { method });
  let res = await handleMonitorPush(req('/api/monitors/push/abcdef0123456789?status=up&ping=12'), env, 'abcdef0123456789');
  assert.equal(res.status, 200);
  let row = await db.prepare("SELECT last_status,last_latency FROM service_monitors WHERE id='m1'").first();
  assert.equal(row.last_status, 'up'); assert.equal(row.last_latency, 12);
  res = await handleMonitorPush(req('/api/monitors/push/abcdef0123456789?status=down&msg=boom'), env, 'abcdef0123456789');
  row = await db.prepare("SELECT last_status,last_error FROM service_monitors WHERE id='m1'").first();
  assert.equal(row.last_status, 'down'); assert.equal(row.last_error, 'boom');
  assert.equal((await handleMonitorPush(req('/x'), env, 'nope')).status, 400);

  const now = Date.now();
  await db.prepare('INSERT INTO maintenance_windows(id,title,starts_at,ends_at,monitor_ids,created_at) VALUES(?,?,?,?,?,?)')
    .bind('w1', 'Upgrade', now - 1000, now + 3600000, '', now).run();
  await db.prepare('INSERT INTO status_announcements(id,title,body,level,created_at) VALUES(?,?,?,?,?)')
    .bind('a1', 'Info penting', 'detail', 'info', now).run();
  const maint = await (await handleMaintenanceAPI(req('/api/maintenance'), env, {})).json();
  assert.equal(maint.maintenance.length, 1);
  const ann = await (await handleAnnouncementsAPI(req('/api/status/announcements'), env, {})).json();
  assert.equal(ann.announcements[0].title, 'Info penting');
  const page = await (await handleStatusPage(env)).text();
  assert.match(page, /Info penting/);
  assert.match(page, /Upgrade/);
  assert.match(page, /90 hari/);
  assert.match(page, /maintenance/);
  // Overdue push during maintenance must not flip to down via cron.
  await db.prepare("UPDATE service_monitors SET last_status='up',last_checked=? WHERE id='m1'").bind(now - 3600000).run();
  await runServiceChecks(env);
  row = await db.prepare("SELECT last_status FROM service_monitors WHERE id='m1'").first();
  assert.equal(row.last_status, 'up');
});

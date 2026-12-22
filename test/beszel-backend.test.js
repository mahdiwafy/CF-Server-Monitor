import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  validateAlertRuleInput, metricValue, compareValue, evaluateRuleState,
  publicChannel, channelToSettings, _resetBeszelTablesMemo,
} from '../src/services/beszelStore.js';
import { handleBeszelAPI, evaluateAlertRules, isBeszelPath } from '../src/handlers/beszelBackend.js';
import { generateToken } from '../src/middleware/auth.js';
import { buildHistoryId } from '../src/database/indexOptimization.js';
import { clearLatestMetricsCache, clearServersListCache } from '../src/utils/cache.js';

function makeDb() {
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    prepare(sql) {
      let binds = [];
      return {
        _sql: sql,
        bind(...args) { binds = args; return this; },
        async run() {
          const res = sqlite.prepare(sql).run(...binds);
          return { meta: { changes: Number(res.changes) } };
        },
        async first() { return sqlite.prepare(sql).get(...binds) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...binds) }; },
      };
    },
    async batch(stmts) {
      // D1 batch returns results for SELECTs too.
      const out = [];
      for (const s of stmts) out.push(s._sql.trimStart().toUpperCase().startsWith('SELECT') ? await s.all() : await s.run());
      return out;
    },
  };
  return { db, sqlite };
}

test('pure alert logic: validation, metric values, duration/repeat/recover', () => {
  assert.ok(validateAlertRuleInput({ server_id: 's', metric: 'nope', threshold: 1 }).error);
  assert.ok(validateAlertRuleInput({ server_id: 's', metric: 'cpu', threshold: 101 }).error);
  assert.ok(validateAlertRuleInput({ server_id: 's', metric: 'offline', threshold: 5, operator: '<' }).error);
  assert.equal(validateAlertRuleInput({ server_id: 's', metric: 'cpu', threshold: 80 }).value.operator, '>=');

  const latest = { cpu: 90, ram_used: 3, ram_total: 4, disk_used: 1, disk_total: 2, net_in_speed: 1250000, net_out_speed: 0, timestamp: 1000 };
  assert.equal(metricValue('ram', latest, null), 75);
  assert.equal(metricValue('network_in', latest, null), 10); // Mbps
  assert.equal(metricValue('offline', latest, null, 1000 + 10 * 60000), 10);
  assert.equal(metricValue('container', null, { containers: [{ name: 'a', status: 'Exited (1)' }, { name: 'b', status: 'Up 1h', health: 'healthy' }] }), 1);
  assert.equal(metricValue('cpu', null, null), null);
  assert.equal(compareValue(null, '>=', 80), null);

  const rule = { state: 'ok', state_since: 0, duration_min: 5, repeat_min: 30, last_notified_at: 0 };
  let t = evaluateRuleState(rule, true, 100000);
  assert.deepEqual([t.state, t.action], ['pending', null]);
  t = evaluateRuleState({ ...rule, state: 'pending', state_since: 100000 }, true, 100000 + 4 * 60000);
  assert.equal(t.action, null);
  t = evaluateRuleState({ ...rule, state: 'pending', state_since: 100000 }, true, 100000 + 5 * 60000);
  assert.deepEqual([t.state, t.action], ['firing', 'fire']);
  t = evaluateRuleState({ ...rule, state: 'firing', last_notified_at: 0 }, true, 31 * 60000);
  assert.equal(t.action, 'repeat');
  t = evaluateRuleState({ ...rule, state: 'firing' }, false, 200000);
  assert.deepEqual([t.state, t.action], ['ok', 'recover']);
  t = evaluateRuleState({ ...rule, state: 'firing' }, null, 200000);
  assert.equal(t.action, null); // missing data never recovers

  const pub = publicChannel({ id: 'c1', name: 'TG', type: 'telegram', enabled: 1, config: JSON.stringify({ bot_token: 'SECRET-TOKEN', chat_id: '12345678' }) });
  assert.ok(!JSON.stringify(pub).includes('SECRET-TOKEN'));
  assert.equal(pub.configured, true);
  assert.equal(channelToSettings({ type: 'email', config: JSON.stringify({ smtp_url: 'smtp://u:p@h:587?to=a@b.c' }) }).tg_bot_token.startsWith('smtp://'), true);
  assert.equal(isBeszelPath('/api/alerts/rules'), true);
  assert.equal(isBeszelPath('/api/alerts/status'), false); // legacy route untouched
});

const { db, sqlite } = makeDb();
sqlite.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)`);
sqlite.exec(`CREATE TABLE servers (id TEXT PRIMARY KEY, name TEXT, server_group TEXT DEFAULT 'Default', region TEXT DEFAULT '', is_hidden TEXT DEFAULT '0', offline_notify_disabled TEXT DEFAULT '0', sort_order INTEGER DEFAULT 0, history_partition_id INTEGER DEFAULT 0, timestamp INTEGER DEFAULT 0)`);
sqlite.exec(`INSERT INTO servers (id,name,history_partition_id,timestamp) VALUES ('srv1','Rumah',1,0)`);
sqlite.exec(`CREATE TABLE metrics_history (id INTEGER PRIMARY KEY, server_id TEXT, timestamp INTEGER, cpu REAL, ram_total REAL, ram_used REAL, disk_total REAL, disk_used REAL, net_in_speed REAL, net_out_speed REAL)`);
sqlite.exec(`CREATE TABLE metrics_daily (server_id TEXT, ts INTEGER, samples INTEGER, cpu REAL, cpu_max REAL, ram_used REAL, disk_used REAL, net_in_speed REAL, net_out_speed REAL, PRIMARY KEY(server_id,ts))`);
const nowMs = Date.now();
sqlite.prepare('INSERT INTO metrics_daily VALUES (?,?,?,?,?,?,?,?,?)').run('srv1', nowMs - 86400000, 100, 50, 90, 1, 1, 10, 10);
function setCpu(cpu, ts = Date.now()) {
  sqlite.exec('DELETE FROM metrics_history');
  sqlite.prepare('INSERT INTO metrics_history VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(buildHistoryId(1, ts), 'srv1', ts, cpu, 4, 2, 100, 50, 0, 0);
  clearLatestMetricsCache(); clearServersListCache();
}
setCpu(95);

const env = { DB: db, API_SECRET: 'agent-secret' };
const sys = {};
const adminToken = await generateToken(env, sys);
_resetBeszelTablesMemo();
const call = (path, { method = 'GET', body, auth = adminToken } = {}) => {
  const req = new Request(`https://monitor.test${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return handleBeszelAPI(req, env, sys, new URL(req.url));
};

test('beszel backend API: rules, channels, tokens, pause, users, export/import', async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { sent.push({ url: String(url), body: opts?.body }); return new Response('{"ok":true}', { status: 200 }); };
  try {
    assert.equal((await call('/api/alerts/rules', { auth: null })).status, 401);
    assert.equal((await call('/api/alerts/rules', { method: 'POST', body: { server_id: 'nope', metric: 'cpu', threshold: 80 } })).status, 404);
    assert.equal((await call('/api/alerts/rules', { method: 'POST', body: { server_id: 'srv1', metric: 'bogus', threshold: 80 } })).status, 400);

    const ruleRes = await call('/api/alerts/rules', { method: 'POST', body: { server_id: 'srv1', name: 'CPU tinggi', metric: 'cpu', threshold: 80 } });
    assert.equal(ruleRes.status, 201);
    const rule = (await ruleRes.json()).rule;

    // Channels: secret never echoed; webhook enabled, telegram disabled.
    const tg = await (await call('/api/notification-channels', { method: 'POST', body: { name: 'TG', type: 'telegram', enabled: false, config: { bot_token: 'SECRET-TOKEN', chat_id: '12345678' } } })).json();
    assert.ok(!JSON.stringify(tg).includes('SECRET-TOKEN'));
    const hook = await (await call('/api/notification-channels', { method: 'POST', body: { name: 'Hook', type: 'webhook', config: { url: 'https://example.test/hook-secret-path' } } })).json();
    assert.ok(!JSON.stringify(hook).includes('hook-secret-path'));
    const testRes = await call(`/api/notification-channels/${hook.channel.id}/test`, { method: 'POST', body: {} });
    assert.equal(testRes.status, 200);
    assert.ok(sent.some(s => s.url.includes('example.test')));

    // API token: shown once, read-only.
    const tok = await (await call('/api/api-tokens', { method: 'POST', body: { name: 'widget', expires_days: 30 } })).json();
    assert.ok(tok.token.startsWith('cfsm_'));
    const tokList = await (await call('/api/api-tokens')).text();
    assert.ok(!tokList.includes(tok.token));
    assert.ok(!tokList.includes('token_hash'));
    const status = await (await call('/api/v1/status', { auth: tok.token })).json();
    assert.equal(status.servers[0].status, 'online');
    assert.equal(status.servers[0].cpu, 95);
    assert.equal((await call('/api/alerts/rules', { method: 'POST', auth: tok.token, body: { server_id: 'srv1', metric: 'ram', threshold: 90 } })).status, 401);
    assert.equal((await call('/api/v1/status', { auth: 'cfsm_deadbeefdeadbeefdeadbeef' })).status, 401);

    // Paused: evaluator does not fire, status reports paused.
    await call('/api/servers/srv1/pause', { method: 'POST', body: { reason: 'maintenance' } });
    let ev = await evaluateAlertRules(env);
    assert.equal(ev.fired, 0);
    const pausedStatus = await (await call('/api/v1/status', { auth: tok.token })).json();
    assert.equal(pausedStatus.servers[0].status, 'paused');
    await call('/api/servers/srv1/resume', { method: 'POST', body: {} });

    // Fires once, event recorded, webhook notified; no repeat without repeat_min.
    sent.length = 0;
    ev = await evaluateAlertRules(env);
    assert.deepEqual([ev.evaluated, ev.fired], [1, 1]);
    assert.ok(sent.some(s => s.url.includes('example.test')));
    ev = await evaluateAlertRules(env);
    assert.equal(ev.fired, 0);
    let events = (await (await call('/api/alerts/events?server_id=srv1')).json()).events;
    assert.equal(events.length, 1);
    assert.equal(events[0].status, 'firing');
    assert.equal((await call(`/api/alerts/events/${events[0].id}/ack`, { method: 'POST', body: {} })).status, 200);
    assert.equal((await call(`/api/alerts/rules/${rule.id}/snooze`, { method: 'POST', body: { minutes: 60 } })).status, 200);

    // Recovery resolves the event (snooze suppresses notify, not state).
    setCpu(10);
    ev = await evaluateAlertRules(env);
    assert.equal(ev.recovered, 1);
    events = (await (await call('/api/v1/alerts', { auth: tok.token })).json()).events;
    assert.equal(events[0].status, 'resolved');
    assert.ok(events[0].acked_at > 0);

    // Users foundation: hashed, never leaked, duplicate rejected, no login.
    const user = await (await call('/api/users', { method: 'POST', body: { username: 'viewer1', role: 'viewer', password: 'password-123' } })).json();
    assert.equal(user.user.login_enabled, false);
    assert.ok(!JSON.stringify(user).includes('password-123'));
    assert.equal((await call('/api/users', { method: 'POST', body: { username: 'viewer1', role: 'admin' } })).status, 409);

    // Export: streamed JSON, no secrets, aggregate history included.
    const exp = await call('/api/admin/export?history_days=30');
    assert.equal(exp.status, 200);
    const expText = await exp.text();
    const backup = JSON.parse(expText);
    assert.equal(backup.format, 'cfsm-beszel-backup');
    assert.equal(backup.history_rows, 1);
    assert.equal(backup.history_aggregate[0].granularity, 'daily');
    for (const secret of ['SECRET-TOKEN', 'hook-secret-path', tok.token, 'password-123'])
      assert.ok(!expText.includes(secret), `export leaked ${secret}`);

    // Import merge: existing rule skipped, new monitor + disabled channel added.
    const imp = await (await call('/api/admin/import', { method: 'POST', body: { config: {
      alert_rules: backup.alert_rules,
      notification_channels: [{ id: 'ch-new', name: 'Baru', type: 'telegram' }],
      service_monitors: [{ id: 'mon-new', name: 'Site', url: 'https://example.test/' }],
      users: backup.users,
    } } })).json();
    assert.equal(imp.imported.alert_rules, 0);
    assert.equal(imp.imported.notification_channels, 1);
    assert.equal(imp.imported.users, 0); // username exists
    const chRow = sqlite.prepare('SELECT enabled, config FROM notification_channels WHERE id=?').get('ch-new');
    assert.equal(chRow.enabled, 0);

    // Token revoke.
    const tokId = tok.token_info.id;
    assert.equal((await call(`/api/api-tokens/${tokId}`, { method: 'DELETE' })).status, 200);
    assert.equal((await call('/api/v1/status', { auth: tok.token })).status, 401);

    // Periodic queries are index-served.
    const plan = (sql, ...binds) => sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...binds).map(r => r.detail).join(' | ');
    assert.match(plan('SELECT * FROM alert_rules WHERE enabled=1 ORDER BY server_id, created_at'), /idx_alert_rules_enabled/);
    assert.match(plan('SELECT * FROM alert_events WHERE server_id=? ORDER BY started_at DESC LIMIT ?', 'srv1', 50), /idx_alert_events_server/);
    assert.match(plan('SELECT * FROM alert_events WHERE started_at < ?', 0), /idx_alert_events_started/);
    assert.match(plan('SELECT id FROM api_tokens WHERE token_hash=?', 'x'), /USING (COVERING )?INDEX/);
    assert.match(plan('SELECT server_id, paused_until FROM server_state WHERE paused=1'), /idx_server_state_paused/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

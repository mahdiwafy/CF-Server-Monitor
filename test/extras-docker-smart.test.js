import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  handleExtrasReport, handleExtrasList, handleDockerCommand,
  handleDockerCommandsList, handleCommandsPoll, handleCommandsResult,
  handleAlertsStatus, handleAlertsTest
} from '../src/handlers/extras.js';
import { getEffectiveOfflineNotifyMinutes, getAlertChannelStatus } from '../src/services/notification.js';
import { generateToken } from '../src/middleware/auth.js';

// Minimal D1 shim over node:sqlite (same pattern as history-rollup.test.js).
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
sqlite.exec(`INSERT INTO servers VALUES ('srv1', 'Rumah'), ('srv2', 'VPS')`);

const env = { DB: db, API_SECRET: 'agent-secret' };
const sys = {};
const adminToken = await generateToken(env, sys);
const req = (path, { method = 'GET', body, auth = true } = {}) => new Request(`https://monitor.test${path}`, {
  method,
  headers: {
    'Content-Type': 'application/json',
    ...(auth ? { Authorization: `Bearer ${adminToken}` } : {})
  },
  body: body === undefined ? undefined : JSON.stringify(body)
});
const report = (id, extra = {}) => handleExtrasReport(req('/api/extras/report', {
  method: 'POST', auth: false,
  body: {
    id, secret: 'agent-secret', hostname: id,
    smart: [{ device: '/dev/sda', model: 'SSD', healthy: true, temp_c: 40, wear_pct: 3, power_on_hours: 1000, serial_number: 'SECRET-SERIAL' }],
    systemd_failed: [],
    containers: [{ name: 'cadence', status: 'Up 2 hours', health: 'healthy' }],
    ...extra
  }
}), env);

test('extras report records SMART daily only (detail at home) and strips serials', async () => {
  assert.equal((await report('srv1')).status, 200);
  assert.equal((await report('srv1')).status, 200); // within the hour: no new daily write
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM smart_history WHERE server_id=?').get('srv1').n, 0);
  const daily = sqlite.prepare('SELECT * FROM smart_daily WHERE server_id=?').all('srv1');
  assert.equal(daily.length, 1);
  assert.equal(daily[0].temp_c, 40);
  // Legacy D1 points remain readable as fallback while home is unset.
  const ins = sqlite.prepare('INSERT INTO smart_history(server_id,device,ts,temp_c,wear_pct) VALUES (?,?,?,?,?)');
  ins.run('srv1', '/dev/sda', Date.now() - 7200000, 39, 1);
  ins.run('srv1', '/dev/sda', Date.now() - 3600000, 40, 1);

  const list = await (await handleExtrasList(req('/api/extras'), env, sys)).json();
  const srv1 = list.servers.find(s => s.id === 'srv1');
  assert.equal(srv1.smart_history['/dev/sda'].length, 2);
  assert.ok(srv1.smart_history['/dev/sda'][0].ts < srv1.smart_history['/dev/sda'][1].ts);
  assert.ok(!JSON.stringify(list).includes('SECRET-SERIAL'));
});

test('docker command lifecycle: queue, duplicate guard, claim, result, audit list', async () => {
  // admin only
  assert.equal((await handleDockerCommand(req('/api/extras/docker/command', {
    method: 'POST', auth: false, body: { server_id: 'srv1', container: 'cadence', action: 'restart' }
  }), env, sys)).status, 401);
  // action allowlist
  assert.equal((await handleDockerCommand(req('/api/extras/docker/command', {
    method: 'POST', body: { server_id: 'srv1', container: 'cadence', action: 'rm' }
  }), env, sys)).status, 400);
  // container must be in the server's reported list
  assert.equal((await handleDockerCommand(req('/api/extras/docker/command', {
    method: 'POST', body: { server_id: 'srv1', container: 'tidak-ada', action: 'stop' }
  }), env, sys)).status, 404);

  const created = await handleDockerCommand(req('/api/extras/docker/command', {
    method: 'POST', body: { server_id: 'srv1', container: 'cadence', action: 'restart' }
  }), env, sys);
  assert.equal(created.status, 201);
  const { id, command } = await created.json();
  assert.equal(command.status, 'pending');
  assert.equal(command.requested_by, 'admin');

  // duplicate while pending/running is rejected
  assert.equal((await handleDockerCommand(req('/api/extras/docker/command', {
    method: 'POST', body: { server_id: 'srv1', container: 'cadence', action: 'stop' }
  }), env, sys)).status, 409);

  // poll requires the agent secret and claims exactly once
  assert.equal((await handleCommandsPoll(req('/api/extras/commands/poll', {
    method: 'POST', auth: false, body: { id: 'srv1', secret: 'salah' }
  }), env)).status, 401);
  const poll = await (await handleCommandsPoll(req('/api/extras/commands/poll', {
    method: 'POST', auth: false, body: { id: 'srv1', secret: 'agent-secret' }
  }), env)).json();
  assert.deepEqual(poll.commands, [{ id, kind: 'docker', target: 'cadence', container: 'cadence', action: 'restart' }]);
  const poll2 = await (await handleCommandsPoll(req('/api/extras/commands/poll', {
    method: 'POST', auth: false, body: { id: 'srv1', secret: 'agent-secret' }
  }), env)).json();
  assert.deepEqual(poll2.commands, []);

  // result only from the owning server; result text truncated to 500 chars
  assert.equal((await handleCommandsResult(req('/api/extras/commands/result', {
    method: 'POST', auth: false,
    body: { id: 'srv2', secret: 'agent-secret', command_id: id, ok: true, result: 'x' }
  }), env)).status, 404);
  assert.equal((await handleCommandsResult(req('/api/extras/commands/result', {
    method: 'POST', auth: false,
    body: { id: 'srv1', secret: 'agent-secret', command_id: id, ok: true, result: 'y'.repeat(900) }
  }), env)).status, 200);

  const list = await (await handleDockerCommandsList(
    req('/api/extras/docker/commands?server_id=srv1'), env, sys)).json();
  assert.equal(list.commands.length, 1);
  assert.equal(list.commands[0].status, 'done');
  assert.equal(list.commands[0].result.length, 500);
  assert.ok(list.commands[0].claimed_at && list.commands[0].finished_at);
});

test('stale collector data rejects commands; old pending commands expire', async () => {
  await report('srv2');
  sqlite.prepare('UPDATE server_extras SET updated_at = ? WHERE server_id=?')
    .run(Date.now() - 16 * 60000, 'srv2');
  const res = await handleDockerCommand(req('/api/extras/docker/command', {
    method: 'POST', body: { server_id: 'srv2', container: 'cadence', action: 'start' }
  }), env, sys);
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, 'collector_inactive');

  // pending older than 5 minutes expires instead of being claimed
  sqlite.prepare(`INSERT INTO docker_commands(id,server_id,container,action,status,requested_at,requested_by)
                  VALUES ('old1','srv2','cadence','start','pending',?,'admin')`)
    .run(Date.now() - 6 * 60000);
  const poll = await (await handleCommandsPoll(req('/api/extras/commands/poll', {
    method: 'POST', auth: false, body: { id: 'srv2', secret: 'agent-secret' }
  }), env)).json();
  assert.deepEqual(poll.commands, []);
  assert.equal(sqlite.prepare('SELECT status FROM docker_commands WHERE id=?').get('old1').status, 'expired');
});

test('offline threshold defaults to 5 min only when a channel is configured', () => {
  assert.equal(getEffectiveOfflineNotifyMinutes({ tg_notify: '0' }), 0);
  assert.equal(getEffectiveOfflineNotifyMinutes({ tg_notify: '0', tg_bot_token: 'tok', tg_chat_id: '1' }), 5);
  assert.equal(getEffectiveOfflineNotifyMinutes({ tg_notify: '10', tg_bot_token: 'tok' }), 10);
  assert.equal(getEffectiveOfflineNotifyMinutes({
    tg_notify: '0', notification_webhook_enabled: 'true', notification_webhook_url: 'https://x.test/h'
  }), 5);

  const status = getAlertChannelStatus({ tg_notify: '0', tg_bot_token: 'tok', tg_chat_id: '1' });
  assert.deepEqual(status, {
    tg_notify_minutes: 5, tg_notify_setting_minutes: 0,
    offline_alert_enabled: true, channel_configured: true, channel_type: 'telegram'
  });
  // token without chat_id dispatches to "unknown" in sendNotification
  assert.equal(getAlertChannelStatus({ tg_notify: '5', tg_bot_token: 'tok' }).channel_configured, false);
});

test('alerts status/test endpoints: admin only, no secrets leaked, send result reported', async (t) => {
  sqlite.prepare(`INSERT INTO settings(key,value) VALUES ('site_options', ?)
                  ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(JSON.stringify({
    tg_notify: '0',
    notification_webhook_enabled: 'true',
    notification_webhook_url: 'https://hooks.test/SECRET-PATH'
  }));

  assert.equal((await handleAlertsStatus(req('/api/alerts/status', { auth: false }), env, sys)).status, 401);

  const statusRes = await handleAlertsStatus(req('/api/alerts/status'), env, sys);
  assert.equal(statusRes.status, 200);
  const status = await statusRes.json();
  assert.equal(status.tg_notify_minutes, 5);          // effective default
  assert.equal(status.tg_notify_setting_minutes, 0);  // stored setting untouched
  assert.equal(status.channel_type, 'webhook');
  assert.equal(status.channel_configured, true);
  assert.ok(!JSON.stringify(status).includes('SECRET-PATH'));

  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async () => new Response('ok', { status: 200 });
  const okRes = await handleAlertsTest(req('/api/alerts/test', { method: 'POST', body: {} }), env, sys);
  assert.equal(okRes.status, 200);
  assert.equal((await okRes.json()).sent, true);

  globalThis.fetch = async () => new Response('boom', { status: 500 });
  const failRes = await handleAlertsTest(req('/api/alerts/test', { method: 'POST', body: {} }), env, sys);
  assert.equal(failRes.status, 502);
  const fail = await failRes.json();
  assert.equal(fail.sent, false);
  assert.ok(!JSON.stringify(fail).includes('SECRET-PATH'));
});

test('extras report stores Beszel-style additive fields with caps', async () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ name: `svc${i}`, state: 'active' }));
  assert.equal((await report('srv2', {
    systemd_services: many,
    systemd_summary: { running: 60, failed: 1 },
    gpus: [{ vendor: 'nvidia', name: 'GPU', util_pct: 10 }],
    interfaces_detail: [{ name: 'eth0', rx_bps: 1, tx_bps: 2 }],
    disk_io: [{ device: 'sda', read_bps: 3, write_bps: 4 }],
    zfs_pools: [{ name: 'tank', health: 'ONLINE' }],
    proxmox: { guests: [{ vmid: 100, name: 'vm', status: 'running' }], running: 1, total: 1 },
  })).status, 200);
  const list = await (await handleExtrasList(req('/api/extras'), env, sys)).json();
  const srv2 = list.servers.find(s => s.id === 'srv2');
  assert.equal(srv2.systemd_services.length, 40); // capped
  assert.deepEqual(srv2.systemd_summary, { running: 60, failed: 1 });
  assert.equal(srv2.gpus[0].vendor, 'nvidia');
  assert.equal(srv2.interfaces_detail[0].name, 'eth0');
  assert.equal(srv2.disk_io[0].device, 'sda');
  assert.equal(srv2.zfs_pools[0].health, 'ONLINE');
  assert.equal(srv2.proxmox.guests[0].vmid, 100);
  // Old collector (fields omitted) still reports fine with empty defaults.
  assert.equal((await report('srv2')).status, 200);
  const list2 = await (await handleExtrasList(req('/api/extras'), env, sys)).json();
  const srv2b = list2.servers.find(s => s.id === 'srv2');
  assert.deepEqual(srv2b.systemd_services, []);
  assert.equal(srv2b.proxmox, null);
});

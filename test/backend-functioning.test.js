import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import {
  handleExtrasReport, handleExtrasList, handleContainerHistory,
  handleExtrasCommand, handleExtrasCommandStatus, handleCommandsPoll,
  handleCommandsResult, handleMonitorHistory, handleMonitorsAPI,
  handleUserSettings, runExtrasRetention, sanitizeContainers,
  sanitizePackageUpdates,
} from '../src/handlers/extras.js';
import { handleBeszelAPI } from '../src/handlers/beszelBackend.js';
import { handleAdminAPI } from '../src/handlers/admin.js';
import {
  generateToken, checkAuth, checkViewerAuth, checkWebSocketAuth,
  validateCredentials, getAuthenticatedUser,
} from '../src/middleware/auth.js';
import { ensureBeszelTables, sha256Hex, generateApiToken } from '../src/services/beszelStore.js';
import { ensureAggregateTables } from '../src/database/historyRollup.js';
import { hashPassword } from '../src/utils/common.js';

// Minimal D1 shim over node:sqlite (same pattern as extras-docker-smart).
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
        async all() { return { results: sqlite.prepare(sql).all(...binds) }; },
      };
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
  return { db, sqlite };
}

const { db, sqlite } = makeDb();
sqlite.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)`);
sqlite.exec(`CREATE TABLE servers (id TEXT PRIMARY KEY, name TEXT)`);
sqlite.exec(`INSERT INTO servers VALUES ('srv1', 'Rumah')`);
await ensureBeszelTables(db);

const env = { DB: db, API_SECRET: 'agent-secret' };
const sys = { is_public: 'false', app_password: 'app-pass-123', username: 'admin', password: '' };
const adminToken = await generateToken(env, sys);
const viewerToken = await generateToken(env, sys, { sub: 'viewer-1', role: 'viewer' });
const req = (path, { method = 'GET', body, token = adminToken, headers = {} } = {}) =>
  new Request(`https://monitor.test${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const report = (extra = {}) => handleExtrasReport(req('/api/extras/report', {
  method: 'POST', token: null,
  body: {
    id: 'srv1', secret: 'agent-secret', hostname: 'rumah',
    smart: [], systemd_failed: [],
    containers: [{
      name: 'cadence', status: 'Up 2 hours (healthy)', health: 'healthy',
      cpu_pct: 12.5, mem: '128MiB / 2GiB', image: 'cadence:latest',
      ports: '0.0.0.0:3000->3000/tcp', stack: 'media',
      mem_mb: 128, mem_limit_mb: 2048, net_rx: 1000000, net_tx: 2000000,
    }, {
      name: 'db', status: 'Exited (1) 3 hours ago', health: '',
      cpu_pct: null, mem: '64MiB / 1GiB',
    }],
    package_updates: { count: 3, packages: ['curl', 'openssl', 'vim'] },
    ...extra,
  },
}), env);

test('aggregate tables lazily gain totals columns', async () => {
  const { db: db2, sqlite: sq2 } = makeDb();
  sq2.exec(`CREATE TABLE metrics_hourly (server_id TEXT, ts INTEGER, samples INTEGER, cpu REAL, PRIMARY KEY(server_id, ts))`);
  sq2.exec(`CREATE TABLE metrics_daily (server_id TEXT, ts INTEGER, samples INTEGER, cpu REAL, PRIMARY KEY(server_id, ts))`);
  await ensureAggregateTables(db2);
  for (const t of ['metrics_hourly', 'metrics_daily']) {
    const cols = sq2.prepare(`PRAGMA table_info(${t})`).all().map(r => r.name);
    for (const c of ['ram_total', 'disk_total', 'swap_total']) assert.ok(cols.includes(c), `${t}.${c}`);
  }
});

test('report sanitizes enriched containers + package_updates, no D1 container history', async () => {
  assert.equal((await report()).status, 200);
  // Detail container history lives at home now: no D1 rows are written.
  const rows = sqlite.prepare('SELECT * FROM container_history WHERE server_id=? ORDER BY name').all('srv1');
  assert.equal(rows.length, 0);

  const list = await (await handleExtrasList(req('/api/extras'), env, sys)).json();
  const srv = list.servers.find(s => s.id === 'srv1');
  assert.equal(srv.containers[0].image, 'cadence:latest');
  assert.equal(srv.containers[0].stack, 'media');
  assert.equal(srv.containers[0].ports, '0.0.0.0:3000->3000/tcp');
  assert.deepEqual(srv.package_updates, { count: 3, packages: ['curl', 'openssl', 'vim'] });

  // Sanitizers cap + type-check hostile input.
  const many = sanitizeContainers(Array.from({ length: 200 }, (_, i) => ({
    name: `c${i}`, status: 'Up', cpu_pct: 'x', mem_mb: '12', net_rx: '99', image: 'i'.repeat(999),
  })));
  assert.equal(many.length, 128);
  assert.equal(many[0].cpu_pct, null);
  assert.equal(many[0].mem_mb, 12);
  assert.equal(many[0].image.length, 256);
  const pkgs = sanitizePackageUpdates({ count: 2, packages: Array.from({ length: 150 }, (_, i) => `p${i}`) });
  assert.equal(pkgs.packages.length, 100);
  assert.equal(pkgs.count, 100);
  assert.deepEqual(sanitizePackageUpdates(null), { count: 0, packages: [] });
});

test('container-history endpoint: auth variants, whitelist, downsample cap', async () => {
  // Legacy D1 rows (pre-migration) serve as fallback while home is unset.
  const legacyIns = sqlite.prepare(
    'INSERT INTO container_history(server_id,name,ts,cpu_pct,mem_mb,net_rx,net_tx,status_up) VALUES (?,?,?,?,?,?,?,1)');
  legacyIns.run('srv1', 'cadence', Date.now() - 60000, 12.5, 128, 1000000, 2000);
  legacyIns.run('srv1', 'db', Date.now() - 60000, 1, 64, 10, 20);
  // viewer + app password + api token can read; anonymous cannot (private)
  const asViewer = await handleContainerHistory(
    req('/api/container-history?server_id=srv1&hours=24', { token: viewerToken }), env, sys);
  assert.equal(asViewer.status, 200);
  const body = await asViewer.json();
  assert.ok(body.points.length >= 2);
  assert.equal(body.source, 'd1-fallback');
  assert.equal(asViewer.headers.get('x-history-source'), 'd1-fallback');
  assert.deepEqual(Object.keys(body.points[0]).sort(),
    ['cpu_pct', 'mem_mb', 'name', 'net_rx', 'net_tx', 'status_up', 'ts']);
  assert.equal((await handleContainerHistory(
    req('/api/container-history?server_id=srv1', { token: null }), env, sys)).status, 401);
  assert.equal((await handleContainerHistory(
    req('/api/container-history?server_id=srv1', { token: null, headers: { 'X-App-Password': 'app-pass-123' } }),
    env, sys)).status, 200);
  const apiTok = generateApiToken();
  sqlite.prepare(`INSERT INTO api_tokens(id,name,token_hash,prefix,scope,expires_at,last_used_at,created_at,revoked_at)
    VALUES ('tok1','t',?,'cfsm_','read',0,0,?,0)`).run(await sha256Hex(apiTok), Date.now());
  assert.equal((await handleContainerHistory(
    req('/api/container-history?server_id=srv1', { token: null, headers: { Authorization: `Bearer ${apiTok}` } }),
    env, sys)).status, 200);
  // /api/extras accepts the same read credentials
  assert.equal((await handleExtrasList(req('/api/extras', { token: viewerToken }), env, sys)).status, 200);
  assert.equal((await handleExtrasList(req('/api/extras', { token: null }), env, sys)).status, 401);

  assert.equal((await handleContainerHistory(req('/api/container-history?hours=24'), env, sys)).status, 400);
  assert.equal((await handleContainerHistory(
    req('/api/container-history?server_id=srv1&hours=5'), env, sys)).status, 400);

  // Dense raw points (1/min x 3 containers x 24h) downsample under the cap.
  const ins = sqlite.prepare(
    'INSERT INTO container_history(server_id,name,ts,cpu_pct,mem_mb,net_rx,net_tx,status_up) VALUES (?,?,?,?,?,?,?,1)');
  const now = Date.now();
  sqlite.exec('BEGIN');
  for (let m = 0; m < 1440; m++) {
    for (const n of ['a', 'b', 'c']) ins.run('dense', n, now - m * 60000, 10, 100, m, m);
  }
  sqlite.exec('COMMIT');
  const dense = await (await handleContainerHistory(
    req('/api/container-history?server_id=dense&hours=24'), env, sys)).json();
  assert.ok(dense.points.length <= 5000, String(dense.points.length));
  assert.ok(dense.points.length >= 800); // 288 buckets x 3 containers, not truncated raw
});

test('generic command: docker logs + systemd, poll/result/status, viewer denied', async () => {
  await report(); // fresh collector snapshot
  const mk = (body, token = adminToken) =>
    handleExtrasCommand(req('/api/extras/command', { method: 'POST', body, token }), env, sys);

  assert.equal((await mk({ server_id: 'srv1', kind: 'docker', target: 'cadence', action: 'logs' }, viewerToken)).status, 401);
  assert.equal((await mk({ server_id: 'srv1', kind: 'vm', target: 'x', action: 'logs' })).status, 400);
  assert.equal((await mk({ server_id: 'srv1', kind: 'docker', target: 'cadence;rm', action: 'logs' })).status, 400);
  assert.equal((await mk({ server_id: 'srv1', kind: 'systemd', target: '../etc', action: 'logs' })).status, 400);
  assert.equal((await mk({ server_id: 'srv1', kind: 'docker', target: 'tidak-ada', action: 'info' })).status, 404);
  assert.equal((await mk({ server_id: 'srv1', kind: 'docker', target: 'cadence', action: 'rm' })).status, 400);

  const created = await mk({ server_id: 'srv1', kind: 'docker', target: 'cadence', action: 'logs' });
  assert.equal(created.status, 201);
  const { id, status } = await created.json();
  assert.equal(status, 'pending');
  // duplicate active target rejected
  assert.equal((await mk({ server_id: 'srv1', kind: 'docker', target: 'cadence', action: 'info' })).status, 409);
  // systemd unit normalized with .service
  const sysd = await mk({ server_id: 'srv1', kind: 'systemd', target: 'nginx', action: 'info' });
  assert.equal(sysd.status, 201);
  assert.equal((await sysd.json()).target, 'nginx.service');

  const poll = await (await handleCommandsPoll(req('/api/extras/commands/poll', {
    method: 'POST', token: null, body: { id: 'srv1', secret: 'agent-secret' },
  }), env)).json();
  assert.equal(poll.commands.length, 2);
  assert.deepEqual(poll.commands.map(c => [c.kind, c.target, c.action]).sort(),
    [['docker', 'cadence', 'logs'], ['systemd', 'nginx.service', 'info']]);

  const longResult = 'log line\n'.repeat(2000); // 18000 chars, under 20k cap
  assert.equal((await handleCommandsResult(req('/api/extras/commands/result', {
    method: 'POST', token: null,
    body: { id: 'srv1', secret: 'agent-secret', command_id: id, ok: true, result: longResult },
  }), env)).status, 200);

  const st = await (await handleExtrasCommandStatus(
    req(`/api/extras/command?id=${id}`), env, sys)).json();
  assert.equal(st.status, 'done');
  assert.equal(st.result, longResult);
  assert.equal(st.kind, 'docker');
  assert.equal((await handleExtrasCommandStatus(
    req(`/api/extras/command?id=${id}`, { token: viewerToken }), env, sys)).status, 401);
  assert.equal((await handleExtrasCommandStatus(
    req('/api/extras/command?id=nope'), env, sys)).status, 404);
});

test('user-settings: admin only, keyed by sub, validated', async () => {
  const empty = await (await handleUserSettings(req('/api/user-settings'), env, sys)).json();
  assert.deepEqual(empty.settings, {});
  const put = await handleUserSettings(req('/api/user-settings', {
    method: 'PUT', body: { settings: { theme: 'dark', chart: { hours: 24 } } },
  }), env, sys);
  assert.equal(put.status, 200);
  const got = await (await handleUserSettings(req('/api/user-settings'), env, sys)).json();
  assert.deepEqual(got.settings, { theme: 'dark', chart: { hours: 24 } });
  // bare object also accepted; other admin sub has isolated settings
  const other = await generateToken(env, sys, { sub: 'admin-2', role: 'admin' });
  const otherGot = await (await handleUserSettings(
    req('/api/user-settings', { token: other }), env, sys)).json();
  assert.deepEqual(otherGot.settings, {});
  assert.equal((await handleUserSettings(
    req('/api/user-settings', { token: viewerToken }), env, sys)).status, 401);
  assert.equal((await handleUserSettings(req('/api/user-settings', {
    method: 'PUT', body: { settings: [1, 2] },
  }), env, sys)).status, 400);
  assert.equal((await handleUserSettings(req('/api/user-settings', {
    method: 'PUT', body: { settings: { blob: 'x'.repeat(70000) } },
  }), env, sys)).status, 413);
});

test('monitor history: public, downsampled, 404/whitelist', async () => {
  sqlite.prepare(`INSERT INTO service_monitors(id,name,url) VALUES ('mon1','Situs','https://example.test/')`).run();
  const ins = sqlite.prepare('INSERT INTO service_checks(monitor_id,ts,ok,latency,error) VALUES (?,?,?,?,?)');
  const now = Date.now();
  sqlite.exec('BEGIN');
  for (let i = 0; i < 8640; i++) { // 30 days at 5-min cadence
    ins.run('mon1', now - i * 300000, i % 10 === 0 ? 0 : 1, 100 + (i % 50), '');
  }
  sqlite.exec('COMMIT');
  const res = await handleMonitorHistory(
    req('/api/monitors/history?id=mon1&hours=2160', { token: null }), env, sys);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.points.length > 0 && body.points.length <= 2000, String(body.points.length));
  assert.deepEqual(Object.keys(body.points[0]).sort(), ['latency_ms', 'ok', 'ts']);
  assert.ok(body.points[0].ts < body.points[body.points.length - 1].ts);
  assert.equal((await handleMonitorHistory(
    req('/api/monitors/history?id=nope', { token: null }), env, sys)).status, 404);
  assert.equal((await handleMonitorHistory(
    req('/api/monitors/history?id=mon1&hours=3', { token: null }), env, sys)).status, 400);
  // monitor CRUD stays admin-only for viewer
  assert.equal((await handleMonitorsAPI(req('/api/monitors', {
    method: 'POST', token: viewerToken, body: { name: 'x', url: 'https://x.test/' },
  }), env, sys)).status, 401);
});

test('retention sweep deletes only expired rows', async () => {
  const now = Date.now(), day = 86400000;
  sqlite.prepare(`INSERT INTO docker_commands(id,server_id,container,action,status,requested_at,kind)
    VALUES ('old-cmd','srv1','cadence','restart','done',?,'docker'),
           ('new-cmd','srv1','cadence','restart','done',?,'docker')`)
    .run(now - 181 * day, now - day);
  sqlite.prepare(`INSERT INTO smart_history(server_id,device,ts) VALUES
    ('srv1','/dev/sda',?),('srv1','/dev/sda',?)`).run(now - 366 * day, now - day);
  sqlite.prepare(`INSERT INTO container_history(server_id,name,ts,status_up) VALUES
    ('srv1','cadence',?,1),('srv1','cadence',?,1)`).run(now - 31 * day, now - day);
  // Legacy raw is migration source: kept until the prune flag is set.
  const kept = await runExtrasRetention(env, now);
  assert.equal(kept.docker_commands, 1);
  assert.equal(kept.smart_history, undefined);
  assert.equal(kept.container_history, undefined);
  const deleted = await runExtrasRetention(
    { ...env, HISTORY_RAW_PRUNE_ENABLED: 'true' }, now);
  assert.equal(deleted.smart_history, 1);
  assert.equal(deleted.container_history, 1);
  assert.ok(sqlite.prepare(`SELECT id FROM docker_commands WHERE id='new-cmd'`).get());
  assert.equal(sqlite.prepare(
    'SELECT COUNT(*) n FROM container_history WHERE server_id=? AND ts<?')
    .get('srv1', now - 30 * day).n, 0);
});

async function craftToken(payload) {
  const secret = env.API_SECRET.padEnd(32, 'x').substring(0, 64);
  const enc = o => btoa(JSON.stringify(o)).replace(/=/g, '');
  const data = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'HMAC', hash: 'SHA-256' }, key,
    new TextEncoder().encode(data));
  return `${data}.${btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/=/g, '')}`;
}

test('roles: viewer read-only, legacy token admin, unknown role rejected', async () => {
  const viewerReq = req('/x', { token: viewerToken });
  assert.equal(await checkAuth(viewerReq, env, sys), false);
  assert.equal(await checkViewerAuth(viewerReq, env, sys), true);
  assert.equal((await getAuthenticatedUser(viewerReq, env, sys)).role, 'viewer');
  assert.equal((await getAuthenticatedUser(viewerReq, env, sys)).sub, 'viewer-1');

  const legacy = await craftToken({ sub: 'admin', iat: 1, exp: Math.floor(Date.now() / 1000) + 3600 });
  assert.equal(await checkAuth(req('/x', { token: legacy }), env, sys), true);
  const bogus = await craftToken({ sub: 'x', role: 'superuser', exp: Math.floor(Date.now() / 1000) + 3600 });
  assert.equal(await checkViewerAuth(req('/x', { token: bogus }), env, sys), false);

  // viewer denied on beszel admin CRUD
  const usersRes = await handleBeszelAPI(
    req('/api/users', { token: viewerToken }), env, sys, new URL('https://monitor.test/api/users'));
  assert.equal(usersRes.status, 401);
});

test('login: users table first (role), legacy fallback, disabled rejected', async () => {
  const now = Date.now();
  sqlite.prepare(`INSERT INTO users(id,username,role,password_hash,enabled,created_at,updated_at)
    VALUES ('u-viewer','budi','viewer',?,1,?,?),('u-off','off','viewer',?,0,?,?)`)
    .run(await hashPassword('budi-password'), now, now, await hashPassword('off-password'), now, now);

  const v = await validateCredentials('budi', 'budi-password', env, sys);
  assert.deepEqual([v.valid, v.role, v.sub], [true, 'viewer', 'u-viewer']);
  assert.equal((await validateCredentials('budi', 'salah', env, sys)).valid, false);
  assert.equal((await validateCredentials('off', 'off-password', env, sys)).valid, false);
  // legacy admin: sys.password empty -> API_SECRET fallback
  const legacy = await validateCredentials('admin', 'agent-secret', env, sys);
  assert.deepEqual([legacy.valid, legacy.role, legacy.sub], [true, 'admin', 'admin']);

  // full /admin/api login mints a viewer token that cannot pass checkAuth
  const login = await handleAdminAPI(req('/admin/api', {
    method: 'POST', token: null,
    body: { action: 'login', username: 'budi', password: 'budi-password' },
  }), env, sys);
  assert.equal(login.status, 200);
  const loginBody = await login.json();
  assert.equal(loginBody.data?.role ?? loginBody.role, 'viewer');
  const token = loginBody.data?.token ?? loginBody.token;
  assert.equal(await checkAuth(req('/x', { token }), env, sys), false);
  assert.equal(await checkViewerAuth(req('/x', { token }), env, sys), true);
});

test('websocket auth: viewer JWT and cfsm_ api_token query', async () => {
  assert.equal(await checkWebSocketAuth(
    new Request(`https://monitor.test/api/ws?token=${viewerToken}`), env, sys), true);
  const apiTok = generateApiToken();
  sqlite.prepare(`INSERT INTO api_tokens(id,name,token_hash,prefix,scope,expires_at,last_used_at,created_at,revoked_at)
    VALUES ('tok-ws','ws',?,'cfsm_','read',0,0,?,0)`).run(await sha256Hex(apiTok), Date.now());
  assert.equal(await checkWebSocketAuth(
    new Request(`https://monitor.test/api/ws?api_token=${apiTok}`), env, sys), true);
  assert.equal(await checkWebSocketAuth(
    new Request('https://monitor.test/api/ws?api_token=cfsm_invalidinvalidinvalid'), env, sys), false);
  assert.equal(await checkWebSocketAuth(
    new Request('https://monitor.test/api/ws'), env, sys), false);
});

test('python collector/agent helpers (parse, cache, argv, validation)', (t) => {
  const script = `
import importlib.util, json, sys, time
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); return mod
col = load("col", "scripts/extras-collector.py")
agent = load("agent", "scripts/docker-command-agent.py")
out = {}
out["sizes"] = [col.parse_size_bytes(x) for x in ["128MiB", "1.2MB", "456kB", "2GiB", "junk"]]
# containers() parsing with stubbed docker output
col.time.sleep = lambda *_: None
col.run = lambda cmd, timeout=20: (
    "abc123\\tweb\\tUp 2 hours (healthy)\\tnginx:1.27\\t0.0.0.0:80->80/tcp\\tsite"
    if cmd[1] == "ps" else
    "/web\\trunning\\t2026-12-31T00:00:00Z\\thealthy"
    if cmd[1] == "inspect" else
    "web\\t3.5%\\t128MiB / 2GiB\\t1.2MB / 3.4MB\\t5MB / 6MB\\t12")
out["container"] = col.containers()[0]
# package cache: fresh cache wins without calling apt/dnf
state = {"package_updates": {"ts": time.time(), "data": {"count": 1, "packages": ["curl"]}}}
out["cached"] = col.package_updates(state)
col._package_updates_uncached = lambda: {"count": 2, "packages": ["a", "b"]}
out["refreshed"] = col.package_updates({})
# agent argv construction (no shell) via stubbed subprocess.run
calls = []
class Proc: returncode = 0; stdout = "ok"; stderr = ""
agent.subprocess.run = lambda argv, **kw: (calls.append(argv), Proc())[1]
agent.run_docker("logs", "web"); agent.run_systemd("logs", "nginx.service")
agent.run_systemd("info", "nginx.service"); agent.run_systemd("restart", "nginx.service")
out["argv"] = calls
out["unit_re"] = [bool(agent.UNIT_RE.match(x)) for x in ["nginx", "a@b.service", "../etc", "x;rm"]]
print(json.dumps(out))
`;
  const res = spawnSync('python3', ['-c', script], { encoding: 'utf8' });
  if (res.error?.code === 'ENOENT') return t.skip('python3 tidak tersedia');
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout.trim().split('\n').pop());
  assert.deepEqual(out.sizes, [134217728, 1200000, 456000, 2147483648, null]);
  assert.equal(out.container.image, 'nginx:1.27');
  assert.equal(out.container.stack, 'site');
  assert.equal(out.container.mem_mb, 128);
  assert.equal(out.container.mem_limit_mb, 2048);
  assert.equal(out.container.net_rx, 1200000);
  assert.equal(out.container.net_tx, 3400000);
  assert.equal(out.container.state, 'running');
  assert.equal(out.container.pids, 12);
  assert.deepEqual(out.cached, { count: 1, packages: ['curl'] });
  assert.deepEqual(out.refreshed, { count: 2, packages: ['a', 'b'] });
  assert.deepEqual(out.argv, [
    ['docker', 'logs', '--tail', '200', 'web'],
    ['journalctl', '-u', 'nginx.service', '-n', '200', '--no-pager', '-o', 'short-iso'],
    ['systemctl', 'status', 'nginx.service', '--no-pager', '-l'],
    ['systemctl', 'restart', 'nginx.service'],
  ]);
  assert.deepEqual(out.unit_re, [true, true, false, false]);
});

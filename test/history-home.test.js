import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  saveMetricsHistory, getLatestMetrics, getLatestMetricsForAllServers,
  getDashboardLatencyHistory, clearDashboardLatencyHistoryCache,
} from '../src/database/schema.js';
import { pullHomeHourlyAggregates, rollupHistory } from '../src/database/historyRollup.js';
import {
  ensureExtrasTables, handleContainerHistory, handlePowerHistory,
  handleMonitorHistory, handleExtrasList, runServiceChecks,
} from '../src/handlers/extras.js';
import { handleHistoryExport } from '../src/handlers/historyExport.js';
import { clearAllCaches } from '../src/utils/cache.js';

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

const homeEnv = (db, extra = {}) => ({
  DB: db, API_SECRET: 'api-secret',
  HISTORY_URL: 'https://cf-history.test', HISTORY_SECRET: 'home-secret',
  ...extra,
});
const req = path => new Request(`https://monitor.test${path}`);
const sys = { is_public: 'true' };

function mockFetch(t, handler) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return handler(String(url), options);
  };
  t.after(() => { globalThis.fetch = real; });
  return calls;
}
const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json' }
});

test('saveMetricsHistory forwards 1-min point home, snapshot throttled, no D1 raw', async t => {
  const { db, sqlite } = makeDb();
  sqlite.exec(`CREATE TABLE metrics_history (id INTEGER PRIMARY KEY, server_id TEXT, timestamp INTEGER)`);
  const calls = mockFetch(t, async () => jsonRes({ ok: true }));
  const waited = [];
  const ctx = { waitUntil: p => waited.push(p) };
  const env = homeEnv(db);
  const now = Date.now();

  const saved = await saveMetricsHistory(db, 'srv-a', 1,
    { cpu: 25, ram_used: 100, ping_ct: 12, loss_ct: 0, ip_v4: '1.2.3.4' },
    'ID', now, 'v1', { env, ctx });
  assert.equal(saved, true);
  await Promise.all(waited);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://cf-history.test/ingest/metrics');
  assert.equal(calls[0].options.headers['X-History-Secret'], 'home-secret');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.server_id, 'srv-a');
  assert.equal(body.ts, now);
  assert.equal(body.metrics.cpu, 25);
  assert.equal(body.metrics.ping_ct, 12);
  assert.ok(!('ip_v4' in body.metrics)); // numeric-only contract

  // Snapshot landed once; raw D1 history untouched.
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM metrics_history').get().n, 0);
  const snap = sqlite.prepare('SELECT * FROM latest_metrics_snapshot WHERE server_id=?').get('srv-a');
  assert.ok(snap);
  assert.equal(JSON.parse(snap.data).cpu, 25);

  // Immediate second report: ~50s throttle skips forward + snapshot.
  const again = await saveMetricsHistory(db, 'srv-a', 1, { cpu: 99 }, 'ID', now + 1000, 'v1', { env, ctx });
  assert.equal(again, false);
  assert.equal(calls.length, 1);

  // Latest reads come from the snapshot.
  clearAllCaches();
  const latest = await getLatestMetrics(db, 'srv-a');
  assert.equal(latest.cpu, 25);
  assert.equal(latest.timestamp, now);
  sqlite.exec(`CREATE TABLE servers (id TEXT PRIMARY KEY, name TEXT, sort_order INTEGER, history_partition_id INTEGER, timestamp INTEGER)`);
  sqlite.exec(`INSERT INTO servers VALUES ('srv-a','A',0,1,0)`);
  const all = await getLatestMetricsForAllServers(db);
  assert.equal(all.get('srv-a').cpu, 25);
  clearAllCaches();
});

test('home failure never fails saveMetricsHistory (snapshot still written)', async t => {
  const { db, sqlite } = makeDb();
  mockFetch(t, async () => { throw new Error('home down'); });
  const env = homeEnv(db);
  const saved = await saveMetricsHistory(db, 'srv-b', 1, { cpu: 7 }, 'ID', Date.now(), '', { env });
  assert.equal(saved, true);
  // Forward is fire-and-forget without ctx; give it a tick, no rejection.
  await new Promise(r => setTimeout(r, 10));
  assert.ok(sqlite.prepare('SELECT * FROM latest_metrics_snapshot WHERE server_id=?').get('srv-b'));
});

test('monitor floor back to config (min 1m): check forwarded, daily incremental, no raw', async t => {
  const { db, sqlite } = makeDb();
  await ensureExtrasTables(db);
  sqlite.exec('DELETE FROM service_monitors'); // drop seeded defaults
  const now = Date.now();
  sqlite.prepare(`INSERT INTO service_monitors(id,name,url,interval_min,enabled,last_status,last_checked)
    VALUES ('mon-1m','Site','https://example.test/',1,1,'up',?)`).run(now - 70000);
  const calls = mockFetch(t, async url => {
    if (url.startsWith('https://cf-history.test/')) return jsonRes({ ok: true });
    return new Response('ok', { status: 200 });
  });
  await runServiceChecks(homeEnv(db));
  const ingest = calls.filter(c => c.url.endsWith('/ingest/check'));
  assert.equal(ingest.length, 1);
  const body = JSON.parse(ingest[0].options.body);
  assert.equal(body.monitor_id, 'mon-1m');
  assert.equal(body.ok, true);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM service_checks').get().n, 0);
  const daily = sqlite.prepare('SELECT * FROM service_checks_daily WHERE monitor_id=?').get('mon-1m');
  assert.equal(daily.total, 1);
  assert.equal(daily.ok_count, 1);
});

test('history reads proxy home, fall back to D1 with source header', async t => {
  const { db, sqlite } = makeDb();
  await ensureExtrasTables(db);
  const env = homeEnv(db);
  let homeUp = true;
  mockFetch(t, async url => {
    if (!homeUp) throw new Error('home down');
    if (url.includes('/history/containers')) return jsonRes({ points: [{ ts: 1, name: 'c', cpu_pct: 5, mem_mb: 10, net_rx: 1, net_tx: 2, status_up: 1 }] });
    if (url.includes('/history/power')) return jsonRes({ points: [{ ts: 1, power_w: 42, voltage_v: 220, current_ma: 200, switch_on: 1, online: 1 }] });
    if (url.includes('/history/checks')) return jsonRes({ points: [{ ts: 1, ok: 1, latency_ms: 33 }] });
    throw new Error(`unexpected ${url}`);
  });
  sqlite.prepare(`INSERT INTO service_monitors(id,name,url) VALUES ('mon-h','Site','https://example.test/')`).run();

  let res = await handleContainerHistory(req('/api/container-history?server_id=srv-h&hours=24'), env, sys);
  assert.equal(res.headers.get('x-history-source'), 'home');
  assert.equal((await res.json()).points[0].name, 'c');

  res = await handlePowerHistory(req('/api/power/history?server_id=srv-h&hours=24'), env, sys);
  assert.equal(res.headers.get('x-history-source'), 'home');
  let body = await res.json();
  assert.equal(body.source, 'home');
  assert.equal(body.points[0].power_w, 42);

  res = await handleMonitorHistory(req('/api/monitors/history?id=mon-h&hours=24'), env, sys);
  assert.equal(res.headers.get('x-history-source'), 'home');
  assert.equal((await res.json()).points[0].latency_ms, 33);

  // Home down + fresh server ids (avoid response caches): D1 fallback.
  homeUp = false;
  sqlite.prepare(`INSERT INTO container_history(server_id,name,ts,cpu_pct,mem_mb,net_rx,net_tx,status_up)
    VALUES ('srv-f','legacy',?,1,2,3,4,1)`).run(Date.now() - 60000);
  res = await handleContainerHistory(req('/api/container-history?server_id=srv-f&hours=24'), env, sys);
  assert.equal(res.headers.get('x-history-source'), 'd1-fallback');
  body = await res.json();
  assert.equal(body.source, 'd1-fallback');
  assert.equal(body.points[0].name, 'legacy');

  res = await handlePowerHistory(req('/api/power/history?server_id=srv-f&hours=24'), env, sys);
  assert.equal(res.headers.get('x-history-source'), 'd1-fallback');
  assert.equal((await res.json()).source, 'd1-fallback');
});

test('extras smart history proxies home devices', async t => {
  const { db, sqlite } = makeDb();
  await ensureExtrasTables(db);
  sqlite.exec(`CREATE TABLE servers (id TEXT PRIMARY KEY, name TEXT)`);
  sqlite.prepare(`INSERT INTO server_extras(server_id,data,updated_at) VALUES ('srv-s','{}',?)`)
    .run(Date.now());
  mockFetch(t, async url => {
    assert.ok(url.includes('/history/smart'));
    return jsonRes({ devices: { '/dev/sda': [{ ts: 1000, temp_c: 41, wear_pct: 2, tbw_bytes: 5, tbr_bytes: 6 }] } });
  });
  const res = await handleExtrasList(req('/api/extras'), homeEnv(db), sys);
  assert.equal(res.headers.get('x-history-source'), 'home');
  const body = await res.json();
  assert.equal(body.source, 'home');
  const srv = body.servers.find(s => s.id === 'srv-s');
  assert.equal(srv.smart_history['/dev/sda'][0].temp_c, 41);
});

test('rollup pulls home hourly aggregates, watermark backfills, samples guard', async t => {
  const { db, sqlite } = makeDb();
  sqlite.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)`);
  sqlite.exec(`CREATE TABLE servers (id TEXT PRIMARY KEY, history_partition_id INTEGER)`);
  sqlite.exec(`CREATE TABLE metrics_history (id INTEGER PRIMARY KEY, server_id TEXT, timestamp INTEGER, cpu REAL)`);
  const now = Date.UTC(2026, 11, 22, 12, 30);
  const hour = Math.floor(now / 3600000) * 3600000 - 3600000;
  let homeUp = false;
  const calls = mockFetch(t, async url => {
    if (!homeUp) throw new Error('home down');
    assert.ok(url.includes('/aggregate/metrics-hourly'));
    return jsonRes({ rows: [
      { server_id: 's2', ts: hour, samples: 60, cpu: 30, cpu_max: 80, ram_total: 16384 },
      { server_id: 's1', ts: hour, samples: 5, cpu: 99 },
    ] });
  });
  const env = homeEnv(db);
  // Home down: pull throws, watermark untouched (backfill next cron).
  await assert.rejects(() => pullHomeHourlyAggregates(db, env, now));
  assert.equal(sqlite.prepare("SELECT value FROM settings WHERE key='history_home_rollup_watermark'").get(), undefined);
  // Existing D1 hourly row with more samples must not be overwritten.
  const { ensureAggregateTables } = await import('../src/database/historyRollup.js');
  await ensureAggregateTables(db);
  sqlite.prepare(`INSERT INTO metrics_hourly(server_id,ts,samples,cpu) VALUES ('s1',?,60,10)`)
    .run(hour);
  homeUp = true;
  const result = await pullHomeHourlyAggregates(db, env, now);
  assert.equal(result.pulled, 1);
  const rows = sqlite.prepare('SELECT * FROM metrics_hourly ORDER BY server_id').all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].cpu, 10); // guard kept richer D1 row for s1
  assert.equal(rows[1].cpu, 30);
  assert.equal(rows[1].ram_total, 16384);
  assert.ok(sqlite.prepare("SELECT value FROM settings WHERE key='history_home_rollup_watermark'").get());
  assert.ok(calls.length >= 2);
});

test('rollupHistory does not prune legacy raw without the verified flag', async () => {
  const { db, sqlite } = makeDb();
  sqlite.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)`);
  sqlite.exec(`CREATE TABLE servers (id TEXT PRIMARY KEY, history_partition_id INTEGER)`);
  const FIELDS = ['cpu','ram_used','swap_used','disk_used','net_in_speed','net_out_speed','processes','tcp_conn','udp_conn','disk_read_bps','disk_write_bps','disk_read_iops','disk_write_iops','disk_await_ms','disk_util','ping_ct','ping_cu','ping_cm','ping_bd','ping_node_1','ping_node_2','ping_node_3','ping_node_4','loss_ct','loss_cu','loss_cm','loss_bd','loss_node_1','loss_node_2','loss_node_3','loss_node_4','ram_total','disk_total','swap_total'];
  sqlite.exec(`CREATE TABLE metrics_history (id INTEGER PRIMARY KEY, server_id TEXT, timestamp INTEGER, ${FIELDS.join(', ')})`);
  const now = Date.UTC(2026, 11, 22, 12, 0);
  sqlite.prepare(`INSERT INTO metrics_history(server_id,timestamp,cpu) VALUES ('s1',?,10)`)
    .run(now - 40 * 86400000);
  let result;
  for (let i = 0; i < 8; i++) result = await rollupHistory(db, now, {});
  assert.equal(result.rawPruneEnabled, false);
  assert.equal(result.prunedRawRows, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM metrics_history').get().n, 1);
});

test('history export: API_SECRET auth, bounded chunks, cursor paging', async () => {
  const { db, sqlite } = makeDb();
  sqlite.exec(`CREATE TABLE power_history (server_id TEXT, ts INTEGER, power_w REAL)`);
  const ins = sqlite.prepare('INSERT INTO power_history VALUES (?,?,?)');
  for (let i = 0; i < 5; i++) ins.run('s1', 1000 + i * 1000, 40 + i);
  const env = homeEnv(db);
  const unauth = await handleHistoryExport(req('/api/history/export?kind=power&from=0&to=10000'), env);
  assert.equal(unauth.status, 401);
  const authReq = path => new Request(`https://monitor.test${path}`, {
    headers: { Authorization: 'Bearer api-secret' }
  });
  let res = await handleHistoryExport(
    authReq('/api/history/export?kind=power&from=0&to=10000&limit=2'), env);
  assert.equal(res.status, 200);
  let body = await res.json();
  assert.equal(body.rows.length, 2);
  assert.ok(body.next_cursor);
  res = await handleHistoryExport(
    authReq(`/api/history/export?kind=power&from=0&to=10000&limit=2&cursor=${body.next_cursor}`), env);
  body = await res.json();
  assert.equal(body.rows.length, 2);
  assert.equal(body.rows[0].ts, 3000);
  res = await handleHistoryExport(
    authReq(`/api/history/export?kind=power&from=0&to=10000&limit=99999&cursor=${body.next_cursor}`), env);
  body = await res.json();
  assert.equal(body.rows.length, 1);
  assert.equal(body.next_cursor, null);
  // limit is capped at 1000 even when asked for more
  res = await handleHistoryExport(authReq('/api/history/export?kind=nope&from=0&to=1'), env);
  assert.equal(res.status, 400);
});

test('dashboard latency window reads home, falls back to snapshot', async t => {
  const { db, sqlite } = makeDb();
  clearDashboardLatencyHistoryCache();
  const now = Date.now();
  let homeUp = true;
  mockFetch(t, async () => {
    if (!homeUp) throw new Error('home down');
    return jsonRes({ points: [
      { timestamp: now - 30 * 60000, ping_ct: 20, loss_ct: 0 },
      { timestamp: now - 60000, ping_ct: 25, loss_ct: 5 },
    ] });
  });
  const env = homeEnv(db);
  let windows = await getDashboardLatencyHistory(db,
    [{ id: 'srv-l', history_partition_id: 1, timestamp: 0 }], { env, now, cache: false });
  let win = windows.get('srv-l');
  assert.ok(win.ping.some(p => p.ct === 25));
  assert.ok(win.loss.some(p => p.ct === 5));

  // Home down, no legacy raw: single snapshot point fills its bucket.
  homeUp = false;
  sqlite.exec(`CREATE TABLE metrics_history (id INTEGER PRIMARY KEY, server_id TEXT, timestamp INTEGER)`);
  await saveMetricsHistory(db, 'srv-l2', 1, { ping_ct: 44, loss_ct: 1 }, '', now - 60000, '', { env: {} });
  windows = await getDashboardLatencyHistory(db,
    [{ id: 'srv-l2', history_partition_id: 1, timestamp: 0 }], { env, now, cache: false });
  win = windows.get('srv-l2');
  assert.ok(win.ping.some(p => p.ct === 44));
  clearDashboardLatencyHistoryCache();
});

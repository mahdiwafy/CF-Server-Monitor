import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { rollupHistory, ensureHistoryTimestampIndexes } from '../src/database/historyRollup.js';
import { handleMonitorsAPI, runServiceChecks, ensureExtrasTables } from '../src/handlers/extras.js';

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

const plan = (sqlite, sql, ...binds) =>
  sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...binds).map(r => r.detail).join(' | ');

const FIELDS = ['cpu','ram_used','swap_used','disk_used','net_in_speed','net_out_speed','processes','tcp_conn','udp_conn','disk_read_bps','disk_write_bps','disk_read_iops','disk_write_iops','disk_await_ms','disk_util','ping_ct','ping_cu','ping_cm','ping_bd','ping_node_1','ping_node_2','ping_node_3','ping_node_4','loss_ct','loss_cu','loss_cm','loss_bd','loss_node_1','loss_node_2','loss_node_3','loss_node_4','ram_total','disk_total','swap_total'];

test('rollup creates timestamp indexes and range queries use them (no full scan)', async () => {
  const { db, sqlite } = makeDb();
  sqlite.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)`);
  sqlite.exec(`CREATE TABLE metrics_history (id INTEGER PRIMARY KEY, server_id TEXT, timestamp INTEGER, ${FIELDS.join(', ')})`);
  const now = Date.UTC(2026, 11, 22, 12, 0, 0);
  const vals = FIELDS.map(() => 1).join(', ');
  sqlite.exec(`INSERT INTO metrics_history (server_id, timestamp, ${FIELDS.join(', ')}) VALUES ('s1', ${now - 3600000}, ${vals})`);

  await rollupHistory(db, now);

  const indexes = sqlite.prepare(
    "SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name);
  assert.ok(indexes.includes('idx_metrics_history_timestamp'), indexes.join(','));
  assert.ok(indexes.includes('idx_metrics_hourly_ts'), indexes.join(','));

  // The three hourly-cron scans that used to read the whole raw table.
  assert.match(plan(sqlite,
    'SELECT server_id, timestamp FROM metrics_history WHERE timestamp >= ? AND timestamp < ?', 0, now),
    /USING INDEX idx_metrics_history_timestamp/);
  assert.match(plan(sqlite,
    'DELETE FROM metrics_history WHERE timestamp < ?', now),
    /USING INDEX idx_metrics_history_timestamp/);
  assert.match(plan(sqlite, 'SELECT MIN(timestamp) AS ts FROM metrics_history'),
    /idx_metrics_history_timestamp/);
  // rollupDaily ts-range over the permanent hourly table.
  assert.match(plan(sqlite,
    'SELECT server_id FROM metrics_hourly WHERE ts >= ? AND ts < ?', 0, now),
    /USING INDEX idx_metrics_hourly_ts/);

  // Idempotent / memoized: second call is a no-op returning the same list.
  assert.deepEqual(await ensureHistoryTimestampIndexes(db), ['idx_metrics_history_timestamp']);
});

test('service uptime reads daily aggregate, backfilled once and incremented per check', async () => {
  const { db, sqlite } = makeDb();
  sqlite.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)`);
  sqlite.exec(`CREATE TABLE servers (id TEXT PRIMARY KEY, name TEXT)`);
  // Pre-existing raw checks from before the aggregate existed.
  sqlite.exec(`CREATE TABLE service_monitors (id TEXT PRIMARY KEY, name TEXT, url TEXT, keyword TEXT DEFAULT '', interval_min INTEGER DEFAULT 5, enabled INTEGER DEFAULT 1, last_status TEXT DEFAULT 'unknown', last_checked INTEGER DEFAULT 0, last_latency INTEGER DEFAULT 0, last_error TEXT DEFAULT '')`);
  sqlite.exec(`CREATE TABLE service_checks (id INTEGER PRIMARY KEY AUTOINCREMENT, monitor_id TEXT, ts INTEGER, ok INTEGER, latency INTEGER, error TEXT)`);
  sqlite.exec(`INSERT INTO service_monitors (id, name, url) VALUES ('m1', 'Site', 'https://example.test/')`);
  const now = Date.now();
  const ins = sqlite.prepare('INSERT INTO service_checks(monitor_id, ts, ok, latency, error) VALUES (?,?,?,?,?)');
  for (let i = 0; i < 9; i++) ins.run('m1', now - (i + 1) * 3600000, 1, 10, '');
  ins.run('m1', now - 10 * 3600000, 0, 10, 'HTTP 500');

  const env = { DB: db, API_SECRET: 'x' };
  const req = () => new Request('https://monitor.test/api/monitors');
  const body = await (await handleMonitorsAPI(req(), env, { is_public: 'true' })).json();
  const m1 = body.monitors.find(m => m.id === 'm1');
  assert.equal(m1.uptime_30d, 90); // 9/10 from backfilled daily buckets

  // A fresh check increments today's bucket instead of rescanning raw rows.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('ok', { status: 200 });
  try {
    await runServiceChecks(env);
  } finally {
    globalThis.fetch = realFetch;
  }
  const daily = sqlite.prepare(
    'SELECT SUM(total) total, SUM(ok_count) ok FROM service_checks_daily WHERE monitor_id=?').get('m1');
  assert.equal(daily.total, 11);
  assert.equal(daily.ok, 10);

  // Retention delete + docker poll + smart window must be index range reads.
  await ensureExtrasTables(db);
  assert.match(plan(sqlite,
    'DELETE FROM service_checks WHERE monitor_id=? AND ts < ?', 'm1', now),
    /USING INDEX idx_service_checks/);
  assert.match(plan(sqlite,
    "SELECT id,container,action FROM docker_commands WHERE server_id=? AND status='pending' ORDER BY requested_at ASC LIMIT 5", 's1'),
    /USING INDEX idx_docker_commands/);
  assert.match(plan(sqlite,
    'SELECT server_id,device,ts FROM smart_history WHERE server_id IN (?) AND ts >= ?', 's1', now),
    /idx_smart_history_server_ts \(server_id=\? AND ts>\?\)/);
  assert.match(plan(sqlite,
    'SELECT id,started_at,ended_at,error FROM service_incidents WHERE monitor_id=? ORDER BY started_at DESC LIMIT 5', 'm1'),
    /USING INDEX idx_service_incidents_monitor/);
});

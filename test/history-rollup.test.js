import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { rollupHistory, getAggregateHistory, aggregateResolution } from '../src/database/historyRollup.js';

// Minimal D1 shim over node:sqlite.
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
    async batch(stmts) { for (const s of stmts) await s.run(); }
  };
  return { db, sqlite };
}

const FIELDS = ['cpu','ram_used','swap_used','disk_used','net_in_speed','net_out_speed','processes','tcp_conn','udp_conn','disk_read_bps','disk_write_bps','disk_read_iops','disk_write_iops','disk_await_ms','disk_util','ping_ct','ping_cu','ping_cm','ping_bd','ping_node_1','ping_node_2','ping_node_3','ping_node_4','loss_ct','loss_cu','loss_cm','loss_bd','loss_node_1','loss_node_2','loss_node_3','loss_node_4','ram_total','disk_total','swap_total'];

test('lifetime rollup aggregates old raw, prunes only aggregated raw, keeps aggregates', async () => {
  const { db, sqlite } = makeDb();
  sqlite.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)`);
  for (const table of ['metrics_history', 'metrics_history_old']) {
    sqlite.exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, server_id TEXT, timestamp INTEGER, ${FIELDS.map(f => `${f}`).join(', ')})`);
  }
  const now = Date.UTC(2026, 11, 22, 12, 0, 0);
  const insert = (table, ts, cpu) => {
    const vals = FIELDS.map(f => f === 'cpu' ? cpu : f === 'ping_ct' ? "'false'" : f === 'ram_total' ? 16384 : f === 'disk_total' ? 512000 : f === 'swap_total' ? 4096 : 1).join(', ');
    sqlite.exec(`INSERT INTO ${table} (server_id, timestamp, ${FIELDS.join(', ')}) VALUES ('s1', ${ts}, ${vals})`);
  };
  // 30 days ago (old table), 10 days ago + 1 hour ago (current table)
  insert('metrics_history_old', now - 30 * 86400000, 10);
  insert('metrics_history_old', now - 30 * 86400000 + 60000, 20);
  insert('metrics_history', now - 10 * 86400000, 30);
  insert('metrics_history', now - 3600000, 40);

  // Backfill chunks are 7 days per pass; run until watermark catches up.
  let result;
  for (let i = 0; i < 8; i++) result = await rollupHistory(db, now, { HISTORY_RAW_PRUNE_ENABLED: 'true' });

  const hourly = sqlite.prepare('SELECT * FROM metrics_hourly ORDER BY ts').all();
  assert.equal(hourly.length, 3);
  assert.equal(hourly[0].cpu, 15); // avg of 10 and 20
  assert.equal(hourly[0].cpu_max, 20);
  assert.equal(hourly[0].ping_ct, null); // 'false' probe excluded, not 0
  assert.equal(hourly[0].ram_total, 16384); // capacity totals survive rollup (MAX)
  assert.equal(hourly[0].disk_total, 512000);
  assert.equal(hourly[0].swap_total, 4096);
  const daily = sqlite.prepare('SELECT * FROM metrics_daily ORDER BY ts').all();
  assert.equal(daily.length, 3);

  // Raw older than 21d pruned only after aggregation; recent raw kept.
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM metrics_history_old').get().n, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM metrics_history').get().n, 2);

  // Long-range read comes from aggregates and still sees the 30-day-old data.
  assert.equal(daily[0].ram_total, 16384);
  const rows = await getAggregateHistory(db, 's1', 2160, 'cpu,ping_ct,load_avg,ram_total,disk_total,swap_total', now);
  assert.equal(rows[0].ram_total, 16384);
  assert.equal(rows[0].disk_total, 512000);
  assert.equal(rows[0].swap_total, 4096);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].cpu, 15);
  assert.equal(rows[0].load_avg, null);
  assert.ok(result.watermark >= now - 3600000);
});

test('downsampling resolution per range', () => {
  assert.deepEqual(aggregateResolution(168), { table: 'metrics_hourly', bucketMs: 3600000 });
  assert.deepEqual(aggregateResolution(720), { table: 'metrics_hourly', bucketMs: 6 * 3600000 });
  assert.deepEqual(aggregateResolution(2160), { table: 'metrics_daily', bucketMs: 86400000 });
  assert.deepEqual(aggregateResolution(8760), { table: 'metrics_daily', bucketMs: 86400000 });
});

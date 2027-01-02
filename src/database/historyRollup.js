import { fetchHistory, historyConfigured, historyQuery } from '../services/historyHome.js';

// Lifetime history: raw metrics (1-minute) are downsampled into permanent
// hourly and daily aggregates. Raw rows are only pruned after they have been
// aggregated, so history from the very first report is never lost while D1
// storage stays bounded (~3 servers: hourly 26k rows/yr, daily 1.1k rows/yr).
const HOUR_MS = 3600000;
const DAY_MS = 86400000;
export const RAW_RETENTION_MS = 21 * DAY_MS;
const BACKFILL_CHUNK_MS = 7 * DAY_MS;
const WATERMARK_KEY = 'history_rollup_watermark';
const HOME_WATERMARK_KEY = 'history_home_rollup_watermark';
// Legacy raw rows are the migration source for the home service. They are
// NOT pruned until migration is verified and this flag is set explicitly:
//   HISTORY_RAW_PRUNE_ENABLED=true
export const rawPruneEnabled = env => String(env?.HISTORY_RAW_PRUNE_ENABLED || '') === 'true';

const AVG_FIELDS = [
  'cpu', 'ram_used', 'swap_used', 'disk_used', 'net_in_speed', 'net_out_speed',
  'processes', 'tcp_conn', 'udp_conn',
  'disk_read_bps', 'disk_write_bps', 'disk_read_iops', 'disk_write_iops',
  'disk_await_ms', 'disk_util',
  'ping_ct', 'ping_cu', 'ping_cm', 'ping_bd',
  'ping_node_1', 'ping_node_2', 'ping_node_3', 'ping_node_4'
];
const MAX_FIELDS = [
  'loss_ct', 'loss_cu', 'loss_cm', 'loss_bd',
  'loss_node_1', 'loss_node_2', 'loss_node_3', 'loss_node_4'
];
// Capacity totals: MAX (not AVG) so a mid-window resize/upgrade keeps the
// real total; without these, long-range charts lost ram/disk/swap totals.
export const TOTAL_FIELDS = ['ram_total', 'disk_total', 'swap_total'];
export const AGGREGATE_FIELDS = Object.freeze([...AVG_FIELDS, ...MAX_FIELDS, 'cpu_max', 'net_in_max', 'net_out_max', ...TOTAL_FIELDS]);

const numeric = field => `CASE WHEN typeof(${field}) IN ('integer','real') THEN ${field} END`;

function aggregateTableSql(name) {
  const cols = AGGREGATE_FIELDS.map(f => `${f} REAL`).join(',\n      ');
  return `CREATE TABLE IF NOT EXISTS ${name} (
      server_id TEXT NOT NULL,
      ts INTEGER NOT NULL,
      samples INTEGER NOT NULL,
      ${cols},
      PRIMARY KEY (server_id, ts)
    )`;
}

const tablesReadyByDb = new WeakMap();
export function ensureAggregateTables(db) {
  let tablesReady = tablesReadyByDb.get(db);
  if (!tablesReady) {
    tablesReady = (async () => {
      await db.batch([
        db.prepare(aggregateTableSql('metrics_hourly')),
        db.prepare(aggregateTableSql('metrics_daily')),
        // rollupDaily filters metrics_hourly by ts alone; the (server_id, ts)
        // PK cannot serve that, so without this index every hourly cron scans
        // the whole permanent hourly table (grows ~26k rows/yr for 3 servers).
        db.prepare('CREATE INDEX IF NOT EXISTS idx_metrics_hourly_ts ON metrics_hourly(ts)')
      ]);
      // Lazy migration for aggregate tables created before TOTAL_FIELDS.
      // PRAGMA-guarded: warm DBs pay two tiny reads per cold isolate and
      // no failed-DDL writes; ALTER only for genuinely missing columns.
      for (const table of ['metrics_hourly', 'metrics_daily']) {
        try {
          const { results } = await db.prepare(`PRAGMA table_info(${table})`).all();
          const cols = new Set(results.map(r => r.name));
          for (const field of TOTAL_FIELDS) {
            if (results.length && !cols.has(field)) {
              await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${field} REAL`).run();
            }
          }
        } catch { /* columns assumed present / DDL raced */ }
      }
    })().catch(err => { tablesReadyByDb.delete(db); throw err; });
    tablesReadyByDb.set(db, tablesReady);
  }
  return tablesReady;
}

const historyIndexesReadyByDb = new WeakMap();
// D1 budget (<=10% free tier): a timestamp index on metrics_history costs
// +1 written row per insert AND per retention delete (~2,880/day at the
// 3-min raw cadence x 3 servers). The PK already encodes (partition,
// time), so rollup/prune run per-partition id-range queries instead and
// the main-table timestamp index is dropped. metrics_history_old gets no
// new inserts, so its timestamp index is free to keep.
export function ensureHistoryTimestampIndexes(db) {
  let historyIndexesReady = historyIndexesReadyByDb.get(db);
  if (!historyIndexesReady) {
    historyIndexesReady = (async () => {
      const created = [];
      if (await tableExists(db, 'metrics_history')) {
        await db.prepare('DROP INDEX IF EXISTS idx_metrics_history_timestamp').run();
      }
      if (await tableExists(db, 'metrics_history_old')) {
        await db.prepare(
          'CREATE INDEX IF NOT EXISTS idx_metrics_history_old_timestamp ON metrics_history_old(timestamp)'
        ).run();
        created.push('idx_metrics_history_old_timestamp');
      }
      return created;
    })().catch(err => { historyIndexesReadyByDb.delete(db); throw err; });
    historyIndexesReadyByDb.set(db, historyIndexesReady);
  }
  return historyIndexesReady;
}

// History PK = partition * 1e13 + YYMMDDHHMMSS (see indexOptimization).
const PARTITION_MULTIPLIER = 10000000000000;
function historyIdBound(partitionId, ts) {
  const d = new Date(ts);
  const pad = v => String(v).padStart(2, '0');
  const key = Number([pad(d.getUTCFullYear() % 100), pad(d.getUTCMonth() + 1),
    pad(d.getUTCDate()), pad(d.getUTCHours()), pad(d.getUTCMinutes()),
    pad(d.getUTCSeconds())].join(''));
  return partitionId * PARTITION_MULTIPLIER + key;
}
async function historyPartitions(db) {
  try {
    const { results } = await db.prepare(
      'SELECT history_partition_id AS pid FROM servers WHERE history_partition_id > 0').all();
    return [...new Set(results.map(r => Number(r.pid)).filter(Boolean))];
  } catch { return []; }
}

async function tableExists(db, name) {
  const row = await db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
  ).bind(name).first();
  return !!row;
}

async function getWatermark(db, key = WATERMARK_KEY) {
  const row = await db.prepare('SELECT value FROM settings WHERE key=?').bind(key).first().catch(() => null);
  const value = Number(row?.value);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

async function setWatermark(db, value, key = WATERMARK_KEY) {
  await db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).bind(key, String(value)).run();
}

// Pull completed hourly aggregates from the home history service and
// upsert them into metrics_hourly. Watermarked, so a home outage simply
// backfills on the next successful cron. A home row never overwrites an
// existing D1 hourly row built from more samples (mixed cutover hour:
// raw D1 points before deploy + home points after, until migration
// import makes the home aggregate complete).
export async function pullHomeHourlyAggregates(db, env, now = Date.now()) {
  if (!historyConfigured(env)) return { pulled: 0, skipped: 'not-configured' };
  await ensureAggregateTables(db);
  const lastCompletedHour = Math.floor(now / HOUR_MS) * HOUR_MS;
  let watermark = await getWatermark(db, HOME_WATERMARK_KEY);
  if (!watermark) watermark = lastCompletedHour;
  // Re-pull the last completed hour too (late points), idempotent.
  const from = Math.max(0, Math.min(watermark, lastCompletedHour - HOUR_MS));
  const to = Math.min(lastCompletedHour, from + BACKFILL_CHUNK_MS);
  if (to <= from) return { pulled: 0, watermark };
  const data = await fetchHistory(env,
    '/aggregate/metrics-hourly' + historyQuery({ from, to }),
    { timeoutMs: 15000 });
  const rows = (Array.isArray(data?.rows) ? data.rows : [])
    .filter(r => r && r.server_id && Number.isFinite(Number(r.ts)));
  let pulled = 0;
  if (rows.length) {
    const { results: existing } = await db.prepare(
      'SELECT server_id, ts, samples FROM metrics_hourly WHERE ts >= ? AND ts < ?')
      .bind(from, to).all().catch(() => ({ results: [] }));
    const existingSamples = new Map((existing || [])
      .map(r => [`${r.server_id}:${r.ts}`, Number(r.samples) || 0]));
    const cols = ['server_id', 'ts', 'samples', ...AGGREGATE_FIELDS];
    const stmt = `INSERT INTO metrics_hourly (${cols.join(', ')})
      VALUES (${cols.map(() => '?').join(', ')})
      ON CONFLICT(server_id, ts) DO UPDATE SET
        ${AGGREGATE_FIELDS.map(f => `${f}=excluded.${f}`).join(', ')}, samples=excluded.samples`;
    const batch = [];
    for (const row of rows) {
      const samples = Math.max(0, Math.round(Number(row.samples) || 0));
      if (samples < (existingSamples.get(`${row.server_id}:${Number(row.ts)}`) || 0)) continue;
      batch.push(db.prepare(stmt).bind(
        String(row.server_id), Number(row.ts), samples,
        ...AGGREGATE_FIELDS.map(f => {
          const v = Number(row[f]);
          return Number.isFinite(v) ? v : null;
        })));
      pulled++;
    }
    for (let i = 0; i < batch.length; i += 50) {
      await db.batch(batch.slice(i, i + 50));
    }
    await rollupDaily(db, Math.floor(from / DAY_MS) * DAY_MS, to);
  }
  // Always persist: without a stored watermark a multi-day home outage
  // would restart from lastCompletedHour and lose the backfill window.
  await setWatermark(db, to, HOME_WATERMARK_KEY);
  return { pulled, watermark: Math.max(watermark, to), from, to };
}

// Aggregate raw rows in [from, to) into metrics_hourly. Idempotent.
export async function rollupHourly(db, from, to) {
  await ensureAggregateTables(db);
  const cols = [...AVG_FIELDS, ...MAX_FIELDS, ...TOTAL_FIELDS].join(', ');
  const parts = [];
  const binds = [];
  const partitions = await historyPartitions(db);
  if (partitions.length) {
    for (const pid of partitions) {
      parts.push(`SELECT server_id, timestamp, ${cols} FROM metrics_history
        WHERE id >= ? AND id < ? AND timestamp >= ? AND timestamp < ?`);
      binds.push(historyIdBound(pid, from), historyIdBound(pid, to), from, to);
    }
  } else {
    // No partition map (fresh/test DB): correctness over budget.
    parts.push(`SELECT server_id, timestamp, ${cols} FROM metrics_history
      WHERE timestamp >= ? AND timestamp < ?`);
    binds.push(from, to);
  }
  if (await tableExists(db, 'metrics_history_old')) {
    parts.push(`SELECT server_id, timestamp, ${cols} FROM metrics_history_old
      WHERE timestamp >= ? AND timestamp < ?`);
    binds.push(from, to);
  }
  const union = parts.join(' UNION ALL ');
  const avgExprs = AVG_FIELDS.map(f => `AVG(${numeric(f)}) AS ${f}`).join(', ');
  const maxExprs = MAX_FIELDS.map(f => `MAX(${numeric(f)}) AS ${f}`).join(', ');
  await db.prepare(`
    INSERT INTO metrics_hourly
      (server_id, ts, samples, ${AGGREGATE_FIELDS.join(', ')})
    SELECT server_id,
      CAST(timestamp / ${HOUR_MS} AS INTEGER) * ${HOUR_MS} AS ts,
      COUNT(*),
      ${avgExprs}, ${maxExprs},
      MAX(${numeric('cpu')}) AS cpu_max,
      MAX(${numeric('net_in_speed')}) AS net_in_max,
      MAX(${numeric('net_out_speed')}) AS net_out_max,
      ${TOTAL_FIELDS.map(f => `MAX(${numeric(f)}) AS ${f}`).join(', ')}
    FROM (${union})
    GROUP BY server_id, ts
    ON CONFLICT(server_id, ts) DO UPDATE SET ${AGGREGATE_FIELDS.map(f => `${f}=excluded.${f}`).join(', ')}, samples=excluded.samples
  `).bind(...binds).run();
}

// Aggregate hourly rows in [from, to) into metrics_daily (sample-weighted).
export async function rollupDaily(db, from, to) {
  await ensureAggregateTables(db);
  const weighted = AVG_FIELDS
    .map(f => `SUM(${f} * samples) / NULLIF(SUM(CASE WHEN ${f} IS NOT NULL THEN samples END), 0) AS ${f}`)
    .join(', ');
  const maxExprs = MAX_FIELDS.map(f => `MAX(${f}) AS ${f}`).join(', ');
  await db.prepare(`
    INSERT INTO metrics_daily
      (server_id, ts, samples, ${AGGREGATE_FIELDS.join(', ')})
    SELECT server_id,
      CAST(ts / ${DAY_MS} AS INTEGER) * ${DAY_MS} AS day_ts,
      SUM(samples),
      ${weighted}, ${maxExprs},
      MAX(cpu_max) AS cpu_max,
      MAX(net_in_max) AS net_in_max,
      MAX(net_out_max) AS net_out_max,
      ${TOTAL_FIELDS.map(f => `MAX(${f}) AS ${f}`).join(', ')}
    FROM metrics_hourly
    WHERE ts >= ? AND ts < ?
    GROUP BY server_id, day_ts
    ON CONFLICT(server_id, ts) DO UPDATE SET ${AGGREGATE_FIELDS.map(f => `${f}=excluded.${f}`).join(', ')}, samples=excluded.samples
  `).bind(from, to).run();
}

/**
 * One rollup pass (hourly cron): aggregate completed hours since the
 * watermark (backfilling old data in 7-day chunks), rebuild affected days,
 * then prune raw rows older than the retention window that are already
 * aggregated. Aggregates are permanent and never pruned.
 */
export async function rollupHistory(db, now = Date.now(), env = null) {
  await ensureAggregateTables(db);
  await ensureHistoryTimestampIndexes(db);
  const lastCompletedHour = Math.floor(now / HOUR_MS) * HOUR_MS;
  let watermark = await getWatermark(db);
  if (watermark === 0) {
    // First run: find the oldest raw row so backfill covers everything kept.
    let oldest = null;
    const partitions = await historyPartitions(db);
    if (partitions.length && await tableExists(db, 'metrics_history')) {
      for (const pid of partitions) {
        const row = await db.prepare(
          'SELECT timestamp AS ts FROM metrics_history WHERE id >= ? ORDER BY id ASC LIMIT 1')
          .bind(pid * PARTITION_MULTIPLIER).first().catch(() => null);
        if (row?.ts && (oldest === null || row.ts < oldest)) oldest = row.ts;
      }
    } else if (await tableExists(db, 'metrics_history')) {
      const row = await db.prepare('SELECT MIN(timestamp) AS ts FROM metrics_history').first().catch(() => null);
      if (row?.ts) oldest = row.ts;
    }
    if (await tableExists(db, 'metrics_history_old')) {
      const row = await db.prepare('SELECT MIN(timestamp) AS ts FROM metrics_history_old').first().catch(() => null);
      if (row?.ts && (oldest === null || row.ts < oldest)) oldest = row.ts;
    }
    watermark = oldest ? Math.floor(oldest / HOUR_MS) * HOUR_MS : lastCompletedHour;
  }
  // Re-aggregate the last completed hour too (late reports), idempotent.
  const from = Math.max(0, Math.min(watermark, lastCompletedHour - HOUR_MS));
  const to = Math.min(lastCompletedHour, from + BACKFILL_CHUNK_MS);
  if (to > from) {
    await rollupHourly(db, from, to);
    await rollupDaily(db, Math.floor(from / DAY_MS) * DAY_MS, to);
    if (to > watermark) await setWatermark(db, to);
    watermark = Math.max(watermark, to);
  }
  // Home hourly aggregates (new detail history). Failure keeps the home
  // watermark untouched so the next cron backfills the gap; legacy raw
  // rollup above already ran, so aggregates never depend on home alone.
  let home = null;
  try {
    home = await pullHomeHourlyAggregates(db, env, now);
  } catch (e) {
    console.warn('[Rollup] home aggregate pull failed:', e?.message || e);
    home = { pulled: 0, error: e?.message || String(e) };
  }
  // Prune raw only where aggregation is guaranteed complete AND the home
  // migration of legacy raw has been verified (explicit flag).
  const pruneBefore = rawPruneEnabled(env)
    ? Math.min(now - RAW_RETENTION_MS, watermark) : 0;
  let pruned = 0;
  if (pruneBefore > 0) {
    const partitions = await historyPartitions(db);
    if (await tableExists(db, 'metrics_history')) {
      if (partitions.length) {
        for (const pid of partitions) {
          const res = await db.prepare(
            'DELETE FROM metrics_history WHERE id >= ? AND id < ?')
            .bind(pid * PARTITION_MULTIPLIER, historyIdBound(pid, pruneBefore)).run();
          pruned += res?.meta?.changes || 0;
        }
      } else {
        const res = await db.prepare('DELETE FROM metrics_history WHERE timestamp < ?').bind(pruneBefore).run();
        pruned += res?.meta?.changes || 0;
      }
    }
    if (await tableExists(db, 'metrics_history_old')) {
      const res = await db.prepare('DELETE FROM metrics_history_old WHERE timestamp < ?').bind(pruneBefore).run();
      pruned += res?.meta?.changes || 0;
    }
  }
  return { watermark, aggregatedUntil: to, prunedRawRows: pruned, home, rawPruneEnabled: rawPruneEnabled(env) };
}

// Long-range history read from permanent aggregates (single source of truth
// derived from the same raw pipeline). Returns rows shaped like raw history.
// Downsampling per range: 7d = hourly points, 30d = 6-hour buckets,
// 90d/1y = daily points. Aggregates are permanent, so every range always
// has data back to the first report.
export function aggregateResolution(hours) {
  if (hours <= 168) return { table: 'metrics_hourly', bucketMs: HOUR_MS };
  if (hours <= 720) return { table: 'metrics_hourly', bucketMs: 6 * HOUR_MS };
  return { table: 'metrics_daily', bucketMs: DAY_MS };
}

export async function getAggregateHistory(db, serverId, hours, columns, now = Date.now()) {
  await ensureAggregateTables(db);
  const { table, bucketMs } = aggregateResolution(hours);
  const cutoff = now - hours * HOUR_MS;
  const wanted = columns.split(',').map(c => c.trim()).filter(c => c && c !== 'timestamp');
  const expr = c => {
    if (!AGGREGATE_FIELDS.includes(c)) return `NULL AS ${c}`;
    if (AVG_FIELDS.includes(c)) return `SUM(${c} * samples) / NULLIF(SUM(CASE WHEN ${c} IS NOT NULL THEN samples END), 0) AS ${c}`;
    return `MAX(${c}) AS ${c}`;
  };
  const select = wanted.map(expr).join(', ');
  const { results } = await db.prepare(
    `SELECT CAST(ts / ${bucketMs} AS INTEGER) * ${bucketMs} AS timestamp, ${select}
     FROM ${table} WHERE server_id = ? AND ts >= ?
     GROUP BY timestamp ORDER BY timestamp ASC`
  ).bind(serverId, cutoff).all();
  return results.map(row => ({ ...row, timestamp: Number(row.timestamp) }));
}

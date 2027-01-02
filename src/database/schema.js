import { getAllServers, getLatestMetricsCache, setLatestMetricsCache, getMetricsHistoryCache, setMetricsHistoryCache, getCacheDuration, clearAllCaches } from '../utils/cache.js';
import { saveSiteOptions, debug, normalizeLongHistoryPoints, DEFAULT_LONG_HISTORY_POINTS } from '../utils/settings.js';
import { attachDiskMetricsObject, flattenDiskMetrics, isDisabledProbeMetric, normalizeProbeMetricRow } from '../utils/metrics.js';
import { ensureServerOptimization, buildHistoryId, getServerHistoryInfo, getHistoryIdRange } from './indexOptimization.js';
import { addHistoryColumns } from './updateDatabase.js';
import { rollupHistory, getAggregateHistory } from './historyRollup.js';
import { fetchHistory, forwardHistory, historyConfigured, historyQuery } from '../services/historyHome.js';
export { rollupHistory };
import {
  buildSparseHistoryQuery,
  shouldUseSparseHistorySampling
} from './historySampling.js';
import {
  createHistoryTableSql,
  HISTORY_INSERT_COLUMNS
} from '../utils/historyFields.js';
import {
  DASHBOARD_LATENCY_WINDOW_CACHE_MAX_SERVERS,
  DASHBOARD_LATENCY_WINDOW_CACHE_TTL_MS,
  DASHBOARD_LATENCY_WINDOW_HOURS,
  DASHBOARD_LATENCY_WINDOW_POINTS,
  DASHBOARD_LATENCY_WINDOW_BATCH_SIZE
} from '../utils/config.js';

let dbInitialized = false;

const LOSS_AGG_COLUMNS = new Set(['loss_ct', 'loss_cu', 'loss_cm', 'loss_bd', 'loss_node_1', 'loss_node_2', 'loss_node_3', 'loss_node_4']);
const DEFAULT_HISTORY_MAX_POINTS = 160;
const LATENCY_NODE_FIELDS = ['ct', 'cu', 'cm', 'bd', 'node_1', 'node_2', 'node_3', 'node_4'];
const DASHBOARD_LATENCY_COLUMNS = LATENCY_NODE_FIELDS
  .flatMap(field => [`ping_${field}`, `loss_${field}`]);
const dashboardLatencyHistoryCache = new Map();

function pruneDashboardLatencyHistoryCache(now = Date.now()) {
  for (const [serverId, entry] of dashboardLatencyHistoryCache) {
    if (!entry || now - entry.cachedAt > DASHBOARD_LATENCY_WINDOW_CACHE_TTL_MS) {
      dashboardLatencyHistoryCache.delete(serverId);
    }
  }

  while (dashboardLatencyHistoryCache.size > DASHBOARD_LATENCY_WINDOW_CACHE_MAX_SERVERS) {
    const oldestServerId = dashboardLatencyHistoryCache.keys().next().value;
    if (oldestServerId === undefined) break;
    dashboardLatencyHistoryCache.delete(oldestServerId);
  }
}

export function clearDashboardLatencyHistoryCache() {
  dashboardLatencyHistoryCache.clear();
}

export async function initDatabase(db) {
  if (dbInitialized) return;

  debug('初始化数据库');
  
  try {
    const SettingTableExists = await db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='settings'
    `).first();
    if (!SettingTableExists) {
      await db.prepare(`
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY, 
          value TEXT
        )
      `).run();
      await saveSiteOptions(db, { servers_optimized: 'true' });
    }

    // 判断servers表是否存在
    const ServerTableExists = await db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='servers'
    `).first();
    if (!ServerTableExists) {
      await db.prepare(`
        CREATE TABLE IF NOT EXISTS servers (
          id TEXT PRIMARY KEY,
          name TEXT,
          server_group TEXT DEFAULT 'Default',
          region TEXT DEFAULT '',
          tags TEXT DEFAULT '',
          note TEXT DEFAULT '',
          price TEXT DEFAULT '',
          billing_cycle TEXT DEFAULT 'month',
          auto_renewal TEXT DEFAULT '0',
          currency TEXT DEFAULT '¥',
          expire_date TEXT DEFAULT '',
          traffic_limit TEXT DEFAULT '',
          traffic_calc_type TEXT DEFAULT 'total',
          traffic_alert_percent INTEGER DEFAULT NULL,
          traffic_alert_state TEXT,
          "interface" TEXT DEFAULT '',
          reset_day INTEGER DEFAULT 1,
          collect_interval INTEGER DEFAULT 0,
          report_interval INTEGER DEFAULT 60,
          wss_report_interval INTEGER DEFAULT 2,
          connection_mode TEXT DEFAULT 'auto',
          ping_mode TEXT DEFAULT 'tcp',
          auto_update TEXT DEFAULT '0',
          custom_ct TEXT DEFAULT '',
          custom_cu TEXT DEFAULT '',
          custom_cm TEXT DEFAULT '',
          custom_bd TEXT DEFAULT '',
          node_1 TEXT DEFAULT '',
          node_2 TEXT DEFAULT '',
          node_3 TEXT DEFAULT '',
          node_4 TEXT DEFAULT '',
          rx_correction REAL DEFAULT NULL,
          tx_correction REAL DEFAULT NULL,
          offline_notify_disabled TEXT DEFAULT '0',
          is_hidden TEXT DEFAULT '0',
          sort_order INTEGER DEFAULT 0,
          history_partition_id INTEGER DEFAULT 0,
          timestamp INTEGER DEFAULT 0
        )
      `).run();
    } else {
      debug('检查servers表优化状态');
      await ensureServerOptimization(db);
    }

    // 确保 metrics_history 表存在（主键 id 已编码分区与时间，无需二级索引）
    await db.prepare(createHistoryTableSql('metrics_history')).run();

    debug('✅ 数据库初始化完成');
    dbInitialized = true;
  } catch (e) {
    console.error('❌ 数据库初始化失败:', e);
  }
}

export async function clearHistory(db) {
  // Lifetime history policy: history is never wiped. Raw rows are downsampled
  // into permanent hourly/daily aggregates (see historyRollup.js); there is
  // no supported path that deletes the accumulated record.
  return { success: false, message: 'historyLifetimeProtected' };
}

function buildHistorySourceQuery(tableName, columns) {
  return `
    SELECT timestamp, ${columns} FROM ${tableName}
    WHERE id >= ?
      AND id <= ?
  `;
}

export async function getMetricsHistory(
  db,
  serverId,
  hours,
  columns,
  server = null,
  longHistoryPoints = DEFAULT_LONG_HISTORY_POINTS
) {
  const now = Date.now();
  const cacheDuration = getCacheDuration(hours);
  if (hours >= 168) {
    // >=7d reads permanent hourly/daily aggregates (downsampled), not raw rows.
    const cachedAgg = getMetricsHistoryCache(serverId, hours, columns, null);
    if (cachedAgg && now - cachedAgg.timestamp < cacheDuration) return cachedAgg.data;
    const agg = await getAggregateHistory(db, serverId, hours, columns, now);
    const result = agg.map(row => attachDiskMetricsObject(normalizeProbeMetricRow(row)));
    setMetricsHistoryCache(serverId, hours, columns, result, null);
    return result;
  }
  const queryHours = Math.min(hours, 168);
  const configuredLongHistoryPoints = queryHours > 1
    ? Number(normalizeLongHistoryPoints(longHistoryPoints))
    : null;
  
  const cached = getMetricsHistoryCache(serverId, hours, columns, configuredLongHistoryPoints);
  if (cached && now - cached.timestamp < cacheDuration) {
    debug(`[History] CACHE HIT: ${serverId}, hours: ${hours}`);
    return cached.data;
  }
  
  const totalMs = queryHours * 60 * 60 * 1000;

  const cutoff = now - queryHours * 60 * 60 * 1000;
  const historyInfo = await getServerHistoryInfo(db, serverId, server);
  const queryStart = Math.max(cutoff, historyInfo.startTimestamp);

  // 判断是否需要查询 metrics_history_old 表
  // 如果实际查询起点早于本周日 00:00 UTC（表轮换时间），说明需要查旧表
  const nowDate = new Date(now);
  const day = nowDate.getUTCDay();
  const thisSunday = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate() - day));
  const needOldTable = queryStart < thisSunday.getTime();
  
  const oldTableExists = needOldTable && !!await db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='metrics_history_old'`
  ).first();

  if (!historyInfo.partitionId) {
    throw new Error('Invalid history partition id');
  }
  const idRange = getHistoryIdRange(historyInfo.partitionId, queryStart);

  const columnList = columns.split(',').map(c => c.trim()).filter(c => c && c !== 'timestamp');
  const sourceColumns = columnList.join(', ');
  const lossColumns = columnList.filter(col => LOSS_AGG_COLUMNS.has(col));
  const lossWindowExpressions = lossColumns.map(col =>
    `MAX(${col}) OVER (PARTITION BY bucket) AS ${col}_bucket_max`
  );
  const selectColumns = columnList.map(col =>
    LOSS_AGG_COLUMNS.has(col) ? `${col}_bucket_max AS ${col}` : col
  );

  const useSparseSampling = shouldUseSparseHistorySampling(queryHours);
  const sparseQueryEnd = Math.floor(now / 1000) * 1000 + 1000;
  const maxPoints = queryHours > 1
    ? configuredLongHistoryPoints
    : DEFAULT_HISTORY_MAX_POINTS;
  const samplingDurationMs = useSparseSampling
    ? Math.max(0, sparseQueryEnd - queryStart)
    : totalMs;
  const intervalMs = Math.max(10_000, Math.ceil(samplingDurationMs / maxPoints));

  debug(
    '[History]',
    'server:', serverId,
    'hours:', hours,
    'queryHours:', queryHours,
    'maxPoints:', maxPoints,
    'interval:', intervalMs,
    'cutoff:', new Date(cutoff).toISOString(),
    'start:', new Date(queryStart).toISOString()
  );

  let rawResult;

  if (useSparseSampling) {
    // Long-range queries sample one complete row per time bucket via primary-key seeks.
    // Computing an exact maximum for loss columns would require scanning every row in the bucket.
    const queryEnd = sparseQueryEnd;
    const firstRangeEnd = Math.min(
      queryEnd,
      queryStart + intervalMs
    );
    const idPrefix = getHistoryIdRange(historyInfo.partitionId).startId;
    const sparseQuery = buildSparseHistoryQuery({
      columns: sourceColumns,
      queryStart,
      queryEnd,
      firstRangeEnd,
      intervalMs,
      idPrefix,
      oldTableExists,
      tableBoundary: thisSunday.getTime()
    });

    debug('[History] SPARSE ID SAMPLING:', sparseQuery.bindValues.length, 'bind values');
    const sparseResult = await db.prepare(sparseQuery.sql).bind(...sparseQuery.bindValues).all();
    rawResult = {
      ...sparseResult,
      results: sparseResult.results
        .filter(row => row.sample_json)
        .map(row => JSON.parse(row.sample_json))
    };
  } else {
    const sourceQueries = [];
    const bindValues = [];

    sourceQueries.push(buildHistorySourceQuery('metrics_history', sourceColumns));
    bindValues.push(idRange.startId, idRange.endId);

    if (oldTableExists) {
      debug('[History] 跨周查询，合并 metrics_history 和 metrics_history_old');
      sourceQueries.push(buildHistorySourceQuery('metrics_history_old', sourceColumns));
      bindValues.push(idRange.startId, idRange.endId);
    }

    bindValues.push(intervalMs);

    rawResult = await db.prepare(`
      WITH history_rows AS (
        ${sourceQueries.join('\n        UNION ALL\n')}
      ),
      bucketed AS (
        SELECT
          timestamp,
          ${sourceColumns},
          CAST(timestamp / ? AS INTEGER) AS bucket
        FROM history_rows
      ),
      sampled AS (
        SELECT
          timestamp,
          ${sourceColumns},
          ROW_NUMBER() OVER (
            PARTITION BY bucket
            ORDER BY timestamp
          ) AS rn
          ${lossWindowExpressions.length ? `,\n          ${lossWindowExpressions.join(',\n          ')}` : ''}
        FROM bucketed
      )
      SELECT timestamp, ${selectColumns.join(', ')}
      FROM sampled
      WHERE rn = 1
    `).bind(...bindValues).all();
  }

  const result = rawResult.results.map(row => attachDiskMetricsObject(normalizeProbeMetricRow({
    ...row,
    timestamp: Number(row.timestamp)
  })));

  result.sort((a, b) => a.timestamp - b.timestamp);

  setMetricsHistoryCache(serverId, hours, columns, result, configuredLongHistoryPoints);

  debug(`[History] FINAL: ${result.length}, interval: ${intervalMs}ms`);

  return result;
}

function normalizeLatencyHistoryValue(value, metricType) {
  if (isDisabledProbeMetric(value)) return false;
  if (value === null || value === undefined || value === '') return null;

  const number = Number(value);
  if (!Number.isFinite(number)) return null;

  if (metricType === 'loss') {
    return Math.max(0, Math.min(100, Math.round(number)));
  }
  return number > 0 ? Math.round(number) : null;
}

function buildLatencyHistoryPoint(row, metricType, { includeEmpty = false } = {}) {
  const timestamp = Number(row?.timestamp);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;

  const point = { ts: timestamp };
  for (const field of LATENCY_NODE_FIELDS) {
    const column = `${metricType}_${field}`;
    if (!Object.prototype.hasOwnProperty.call(row, column)) continue;
    const value = normalizeLatencyHistoryValue(row[column], metricType);
    if (value !== null) point[field] = value;
    else if (includeEmpty) point[field] = null;
  }

  return includeEmpty || Object.keys(point).length > 1 ? point : null;
}

function normalizeDashboardLatencyRows(rows, options = {}) {
  const ping = [];
  const loss = [];

  for (const row of rows || []) {
    const pingPoint = buildLatencyHistoryPoint(row, 'ping', options);
    if (pingPoint) ping.push(pingPoint);

    const lossPoint = buildLatencyHistoryPoint(row, 'loss', options);
    if (lossPoint) loss.push(lossPoint);
  }

  ping.sort((a, b) => a.ts - b.ts);
  loss.sort((a, b) => a.ts - b.ts);
  return { ping, loss };
}

function parseDashboardLatencySample(row) {
  if (!row?.sample_json) return null;
  try {
    return JSON.parse(row.sample_json);
  } catch (_) {
    return null;
  }
}

function normalizeDashboardLatencyWindow(sampleRows, { queryStart, intervalMs, points }) {
  const rows = Array.from({ length: points }, (_, index) => {
    const bucketTimestamp = queryStart + index * intervalMs;
    const sample = parseDashboardLatencySample(sampleRows?.[index]);
    if (!sample || typeof sample !== 'object') {
      return { timestamp: bucketTimestamp };
    }

    return {
      ...sample,
      sample_timestamp: Number(sample.timestamp),
      timestamp: bucketTimestamp
    };
  });

  return normalizeDashboardLatencyRows(rows, { includeEmpty: true });
}

export async function getDashboardLatencyHistory(db, servers, options = {}) {
  const serverList = Array.isArray(servers) ? servers : [];
  const serverIds = serverList.map(server => String(server?.id || '').trim()).filter(Boolean);
  if (serverIds.length === 0) return new Map();

  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const useCache = options.cache !== false;
  const result = new Map();
  const serversToFetch = [];

  if (useCache) {
    pruneDashboardLatencyHistoryCache(now);
  }

  for (const server of serverList) {
    const serverId = String(server?.id || '').trim();
    if (!serverId) continue;

    const cached = dashboardLatencyHistoryCache.get(serverId);
    if (useCache && cached && now - cached.cachedAt < DASHBOARD_LATENCY_WINDOW_CACHE_TTL_MS) {
      result.set(serverId, cached.window);
      continue;
    }
    serversToFetch.push(server);
  }

  if (serversToFetch.length === 0) return result;

  const points = Number.isInteger(options.points) && options.points > 0
    ? options.points
    : DASHBOARD_LATENCY_WINDOW_POINTS;
  const queryEnd = Math.floor(now / 1000) * 1000 + 1000;
  const cutoff = now - DASHBOARD_LATENCY_WINDOW_HOURS * 60 * 60 * 1000;
  const columns = DASHBOARD_LATENCY_COLUMNS.join(', ');

  const nowDate = new Date(now);
  const day = nowDate.getUTCDay();
  const thisSunday = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate() - day));
  const oldTableExists = cutoff < thisSunday.getTime() && !!await db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='metrics_history_old'`
  ).first();

  const queryStart = cutoff;
  const intervalMs = Math.max(10_000, Math.ceil((queryEnd - queryStart) / points));
  const firstRangeEnd = Math.min(queryEnd, queryStart + intervalMs);
  const items = [];

  // 窗口由 now/points 决定，与服务器无关：无效窗口直接给所有服务器返回空数据
  if (queryStart >= queryEnd) {
    for (const server of serversToFetch) {
      const serverId = String(server?.id || '').trim();
      if (serverId) result.set(serverId, { ping: [], loss: [] });
    }
    return result;
  }

  // 结果落盘只有这两个出口：窗口 + 缓存，避免同样的样板散落在四条路径上
  const applyWindow = (serverId, rows) => {
    const window = normalizeDashboardLatencyWindow(rows, { queryStart, intervalMs, points });
    result.set(serverId, window);
    if (useCache) {
      dashboardLatencyHistoryCache.set(serverId, { cachedAt: now, window });
    }
  };
  const applyEmpty = serverId => {
    const empty = { ping: [], loss: [] };
    result.set(serverId, empty);
    if (useCache) {
      dashboardLatencyHistoryCache.set(serverId, { cachedAt: now, window: empty });
    }
  };

  // Home first: detail latency points live on the home history service.
  // Any server home cannot serve falls through to the D1 raw/snapshot
  // path below, so the dashboard still renders while home is down.
  let remainingServers = serversToFetch;
  if (historyConfigured(options.env)) {
    const homeResults = await Promise.all(serversToFetch.map(async server => {
      const serverId = String(server?.id || '').trim();
      if (!serverId) return { server, ok: true };
      try {
        const data = await fetchHistory(options.env, '/history/metrics' + historyQuery({
          server_id: serverId, from: queryStart, to: queryEnd, max_points: points
        }));
        const homePoints = Array.isArray(data?.points) ? data.points : null;
        if (!homePoints) throw new Error('history home: points missing');
        const sampleRows = Array.from({ length: points }, () => null);
        for (const point of homePoints) {
          const ts = Number(point?.timestamp ?? point?.ts);
          if (!Number.isFinite(ts) || ts < queryStart || ts >= queryEnd) continue;
          const bucket = Math.min(points - 1, Math.floor((ts - queryStart) / intervalMs));
          sampleRows[bucket] = { sample_json: JSON.stringify({ ...point, timestamp: ts }) };
        }
        applyWindow(serverId, sampleRows);
        return { server, ok: true };
      } catch (e) {
        debug('[DashboardLatency] home history failed:', serverId, e?.message || e);
        return { server, ok: false };
      }
    }));
    remainingServers = homeResults.filter(r => !r.ok).map(r => r.server);
    if (remainingServers.length === 0) return result;
  }

  // Snapshot fallback points (single latest point per server) for when
  // neither home nor legacy D1 raw has latency rows any more.
  const snapshotByServer = new Map();
  try {
    const ids = remainingServers.map(server => String(server?.id || '').trim()).filter(Boolean);
    if (ids.length) {
      await ensureLatestSnapshotTable(db).catch(() => null);
      const { results: snapRows } = await db.prepare(
        `SELECT server_id, timestamp, data FROM ${LATEST_SNAPSHOT_TABLE}
         WHERE server_id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
      for (const row of snapRows || []) {
        const parsed = parseSnapshotRow(row);
        if (parsed) snapshotByServer.set(row.server_id, parsed);
      }
    }
  } catch { /* snapshot fallback is best-effort */ }
  const applySnapshotWindow = (serverId) => {
    const snap = snapshotByServer.get(serverId);
    if (!snap || !(snap.timestamp >= queryStart && snap.timestamp < queryEnd)) {
      applyEmpty(serverId);
      return;
    }
    const sampleRows = Array.from({ length: points }, () => null);
    const bucket = Math.min(points - 1, Math.floor((snap.timestamp - queryStart) / intervalMs));
    sampleRows[bucket] = { sample_json: JSON.stringify(snap) };
    applyWindow(serverId, sampleRows);
  };

  for (const server of remainingServers) {
    const serverId = String(server?.id || '').trim();
    if (!serverId) continue;

    try {
      const historyInfo = await getServerHistoryInfo(db, serverId, server);
      if (!historyInfo.partitionId) {
        applySnapshotWindow(serverId);
        continue;
      }

      const idPrefix = getHistoryIdRange(historyInfo.partitionId).startId;
      const sparseQuery = buildSparseHistoryQuery({
        columns,
        queryStart,
        queryEnd,
        firstRangeEnd,
        intervalMs,
        idPrefix,
        oldTableExists,
        tableBoundary: thisSunday.getTime(),
        sampleOrder: 'DESC'
      });
      items.push({ serverId, sparseQuery });
    } catch (e) {
      debug('[DashboardLatency] query failed:', serverId, e?.message || e);
      applySnapshotWindow(serverId);
    }
  }

  for (let offset = 0; offset < items.length; offset += DASHBOARD_LATENCY_WINDOW_BATCH_SIZE) {
    const chunk = items.slice(offset, offset + DASHBOARD_LATENCY_WINDOW_BATCH_SIZE);
    let batchResults;
    try {
      batchResults = await db.batch(chunk.map(item =>
        db.prepare(item.sparseQuery.sql).bind(...item.sparseQuery.bindValues)
      ));
      if (!Array.isArray(batchResults)) {
        throw new TypeError('db.batch() returned a non-array result');
      }
    } catch (batchError) {
      debug('[DashboardLatency] batch query failed, falling back to per-server query:', batchError?.message || batchError);
      await Promise.all(chunk.map(async item => {
        try {
          const rawResult = await db.prepare(item.sparseQuery.sql).bind(...item.sparseQuery.bindValues).all();
          applyWindow(item.serverId, rawResult.results);
        } catch (e) {
          debug('[DashboardLatency] query failed:', item.serverId, e?.message || e);
          applySnapshotWindow(item.serverId);
        }
      }));
      continue;
    }

    for (let index = 0; index < chunk.length; index++) {
      const { serverId } = chunk[index];
      // 单台后处理异常只降级这一台，不能穿透到 /api/servers 让整页失败
      try {
        const rows = batchResults[index]?.results;
        if (!Array.isArray(rows)) {
          applySnapshotWindow(serverId);
          continue;
        }
        applyWindow(serverId, rows);
      } catch (e) {
        debug('[DashboardLatency] apply batch result failed:', serverId, e?.message || e);
        applySnapshotWindow(serverId);
      }
    }
  }

  return result;
}


export async function weeklyCleanup(db, env = null) {
  // Former weekly table rotation (which dropped history older than ~2 weeks)
  // is replaced by lifetime downsampling: aggregate raw into permanent
  // hourly/daily tables, then prune only already-aggregated raw rows.
  try {
    const result = await rollupHistory(db, Date.now(), env);
    return { success: true, message: 'historyRollup', ...result };
  } catch (e) {
    console.error('[Rollup] history rollup failed:', e);
    return { success: false, error: e.message };
  }
}

// Detail history lives on the home history service; D1 keeps only a
// 1-row-per-server latest snapshot (dashboard/offline/alerts keep working
// while home is down). Persist cadence is 1 minute again: the 1-min
// aggregate point is forwarded home, the snapshot upserts at most every
// ~5 minutes. HTTP-report agents bypass the DO throttle, so enforce the
// ~50s floor per isolate here.
export const LATEST_SNAPSHOT_TABLE = 'latest_metrics_snapshot';
export const LATEST_SNAPSHOT_INTERVAL_MS = 290000;
const snapshotTablesReady = new WeakMap();
export function ensureLatestSnapshotTable(db) {
  let ready = snapshotTablesReady.get(db);
  if (!ready) {
    ready = db.prepare(`CREATE TABLE IF NOT EXISTS ${LATEST_SNAPSHOT_TABLE} (
      server_id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL,
      data TEXT NOT NULL, updated_at INTEGER NOT NULL)`).run()
      .then(() => true)
      .catch(err => { snapshotTablesReady.delete(db); throw err; });
    snapshotTablesReady.set(db, ready);
  }
  return ready;
}

const lastHistoryWriteByDb = new WeakMap();
const lastSnapshotWriteByDb = new WeakMap();
function perDbMap(store, db) {
  let map = store.get(db);
  if (!map) { map = new Map(); store.set(db, map); }
  return map;
}

export function buildLatestMetricsRow(serverId, metrics, regionCode = '', timestamp = null, agentVersion = '') {
  const rawTimestamp = Number(timestamp);
  const now = Number.isFinite(rawTimestamp) && rawTimestamp > 0
    ? (rawTimestamp < 10000000000 ? rawTimestamp * 1000 : rawTimestamp)
    : Date.now();
  const DISABLED_PROBE_VALUE = 'false';
  const parsePing = (val) => {
    if (isDisabledProbeMetric(val)) return DISABLED_PROBE_VALUE;
    const num = parseInt(val);
    return (num > 0) ? num : null;
  };
  const parseLoss = (val) => {
    if (isDisabledProbeMetric(val)) return DISABLED_PROBE_VALUE;
    const num = parseInt(val);
    if (Number.isNaN(num)) return null;
    return Math.max(0, Math.min(100, num));
  };
  const diskMetrics = flattenDiskMetrics(metrics);
  return {
    server_id: serverId,
    timestamp: now,
    agent_version: agentVersion || '',
    cpu: parseFloat(metrics.cpu) || 0,
    load_avg: metrics.load || metrics.load_avg || '0 0 0',
    net_in_speed: parseFloat(metrics.net_in_speed) || 0,
    net_out_speed: parseFloat(metrics.net_out_speed) || 0,
    net_rx: parseFloat(metrics.net_rx) || 0,
    net_tx: parseFloat(metrics.net_tx) || 0,
    processes: parseInt(metrics.processes) || 0,
    tcp_conn: parseInt(metrics.tcp_conn) || 0,
    udp_conn: parseInt(metrics.udp_conn) || 0,
    ping_ct: parsePing(metrics.ping_ct),
    ping_cu: parsePing(metrics.ping_cu),
    ping_cm: parsePing(metrics.ping_cm),
    ping_bd: parsePing(metrics.ping_bd),
    ping_node_1: parsePing(metrics.ping_node_1),
    ping_node_2: parsePing(metrics.ping_node_2),
    ping_node_3: parsePing(metrics.ping_node_3),
    ping_node_4: parsePing(metrics.ping_node_4),
    loss_ct: parseLoss(metrics.loss_ct),
    loss_cu: parseLoss(metrics.loss_cu),
    loss_cm: parseLoss(metrics.loss_cm),
    loss_bd: parseLoss(metrics.loss_bd),
    loss_node_1: parseLoss(metrics.loss_node_1),
    loss_node_2: parseLoss(metrics.loss_node_2),
    loss_node_3: parseLoss(metrics.loss_node_3),
    loss_node_4: parseLoss(metrics.loss_node_4),
    ram_total: parseFloat(metrics.ram_total) || 0,
    ram_used: parseFloat(metrics.ram_used) || 0,
    swap_total: parseFloat(metrics.swap_total) || 0,
    swap_used: parseFloat(metrics.swap_used) || 0,
    disk_total: parseFloat(metrics.disk_total) || 0,
    disk_used: parseFloat(metrics.disk_used) || 0,
    disk_read_bps: diskMetrics.disk_read_bps,
    disk_write_bps: diskMetrics.disk_write_bps,
    disk_read_iops: diskMetrics.disk_read_iops,
    disk_write_iops: diskMetrics.disk_write_iops,
    disk_await_ms: diskMetrics.disk_await_ms,
    disk_util: diskMetrics.disk_util,
    cpu_cores: parseInt(metrics.cpu_cores) || 0,
    cpu_info: metrics.cpu_info || '',
    gpu_info: Array.isArray(metrics.gpu_info) ? JSON.stringify(metrics.gpu_info) : (metrics.gpu_info || ''),
    arch: metrics.arch || '',
    os: metrics.os || '',
    kernel_version: metrics.kernel_version || '',
    region: regionCode,
    ip_v4: metrics.ip_v4 || '0',
    ip_v6: metrics.ip_v6 || '0',
    boot_time: metrics.boot_time || '',
    net_rx_monthly: parseFloat(metrics.net_rx_monthly) || 0,
    net_tx_monthly: parseFloat(metrics.net_tx_monthly) || 0
  };
}

// Numeric-only payload for the home ingest contract {field: number}.
export function numericMetricsPayload(row) {
  const out = {};
  for (const [field, value] of Object.entries(row)) {
    if (field === 'server_id' || field === 'timestamp') continue;
    if (typeof value === 'number' && Number.isFinite(value)) out[field] = value;
  }
  return out;
}

export async function saveMetricsHistory(db, serverId, historyPartitionId, metrics, regionCode = '', timestamp = null, agentVersion = '', options = {}) {
  const writes = perDbMap(lastHistoryWriteByDb, db);
  if (Date.now() - (writes.get(serverId) || 0) < 50000) return false;
  writes.set(serverId, Date.now());
  const row = buildLatestMetricsRow(serverId, metrics, regionCode, timestamp, agentVersion);
  // Forward the 1-minute point home; failure never fails the agent ack.
  forwardHistory(options.env, '/ingest/metrics', {
    server_id: serverId, ts: row.timestamp, metrics: numericMetricsPayload(row)
  }, options.ctx || null);
  // Latest snapshot: at most one upsert per ~5 min per server (in-memory
  // throttle + SQL guard so parallel isolates cannot exceed it either).
  const snapshots = perDbMap(lastSnapshotWriteByDb, db);
  if (Date.now() - (snapshots.get(serverId) || 0) >= LATEST_SNAPSHOT_INTERVAL_MS) {
    snapshots.set(serverId, Date.now());
    try {
      await ensureLatestSnapshotTable(db);
      await db.prepare(`INSERT INTO ${LATEST_SNAPSHOT_TABLE} (server_id, timestamp, data, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(server_id) DO UPDATE SET
          timestamp = excluded.timestamp, data = excluded.data, updated_at = excluded.updated_at
        WHERE excluded.updated_at - ${LATEST_SNAPSHOT_TABLE}.updated_at >= ${LATEST_SNAPSHOT_INTERVAL_MS}
           OR excluded.timestamp > ${LATEST_SNAPSHOT_TABLE}.timestamp + ${LATEST_SNAPSHOT_INTERVAL_MS}`)
        .bind(serverId, row.timestamp, JSON.stringify(row), Date.now()).run();
    } catch (e) {
      console.error('保存 latest snapshot 失败:', e);
    }
  }
  return true;
}

function parseSnapshotRow(row) {
  if (!row) return null;
  try {
    const data = JSON.parse(row.data || '{}');
    if (!data || typeof data !== 'object') return null;
    return normalizeProbeMetricRow({ ...data, server_id: row.server_id, timestamp: Number(row.timestamp) });
  } catch { return null; }
}

// Legacy raw fallback (pre-migration rows) so latest keeps working until
// the first snapshot lands for a server.
async function getLatestMetricsFromRaw(db, serverId, server = null) {
  const historyInfo = await getServerHistoryInfo(db, serverId, server);
  if (!historyInfo.partitionId) return null;
  const rangeStart = historyInfo.startTimestamp > 0 ? historyInfo.startTimestamp : null;
  const { startId, endId } = getHistoryIdRange(historyInfo.partitionId, rangeStart);
  const result = await db.prepare(`
    SELECT * FROM metrics_history WHERE id >= ? AND id <= ?
    ORDER BY id DESC LIMIT 1`).bind(startId, endId).first();
  return result ? normalizeProbeMetricRow(result) : null;
}

export async function getLatestMetrics(db, serverId, server = null) {
  try {
    await ensureLatestSnapshotTable(db).catch(() => null);
    const row = await db.prepare(
      `SELECT server_id, timestamp, data FROM ${LATEST_SNAPSHOT_TABLE} WHERE server_id = ?`
    ).bind(serverId).first().catch(() => null);
    const snapshot = parseSnapshotRow(row);
    if (snapshot) return snapshot;
    return await getLatestMetricsFromRaw(db, serverId, server);
  } catch (e) {
    console.error('获取最新指标数据失败:', e);
    return null;
  }
}

/**
 * Latest full metrics per server from the 1-row snapshot table (one
 * bounded query, no raw-history scan). Servers without a snapshot yet
 * (pre-migration) fall back to their legacy raw row.
 */
export async function getLatestMetricsForAllServers(db) {
  const now = Date.now();
  const cacheInfo = getLatestMetricsCache();
  if (cacheInfo.cache && now - cacheInfo.time < cacheInfo.ttl) {
    return cacheInfo.cache;
  }
  const result = new Map();
  try {
    const servers = await getAllServers(db);
    if (servers.length === 0) {
      setLatestMetricsCache(result);
      return result;
    }
    await ensureLatestSnapshotTable(db).catch(() => null);
    const { results } = await db.prepare(
      `SELECT server_id, timestamp, data FROM ${LATEST_SNAPSHOT_TABLE}`).all()
      .catch(() => ({ results: [] }));
    for (const row of results || []) {
      const parsed = parseSnapshotRow(row);
      if (parsed) result.set(row.server_id, parsed);
    }
    for (const server of servers) {
      if (result.has(server.id)) continue;
      try {
        const metrics = await getLatestMetricsFromRaw(db, server.id, server);
        if (metrics) result.set(server.id, metrics);
      } catch (err) {
        debug(`Server ${server.id} latest raw fallback failed: ${err.message}`);
      }
    }
    setLatestMetricsCache(result);
    return result;
  } catch (e) {
    console.error('获取所有服务器最新指标数据失败:', e);
    const fallback = getLatestMetricsCache();
    return fallback.cache || new Map();
  }
}

// 从"完整指标"缓存中抽取每台服务器的最新上报时间戳（完整行是轻量结果的超集）
function extractTimestampsFromMetricsCache(cache, servers = null) {
  const map = new Map();
  if (!cache) return map;
  if (servers) {
    for (const server of servers) {
      const metrics = cache.get(server.id);
      if (metrics) map.set(server.id, metrics.timestamp);
    }
    return map;
  }
  for (const [id, metrics] of cache) {
    if (metrics) map.set(id, metrics.timestamp);
  }
  return map;
}

/**
 * Latest report timestamp per server from the snapshot table.
 * Snapshot cadence is ~5 min, so callers must allow that much slack
 * before declaring a server offline (see checkOfflineNodes).
 * @returns {Promise<Map|null>} null on query failure with no cache, so
 *   callers skip the check instead of alerting every server offline.
 */
export async function getLatestTimestampsForAllServers(db, { servers = null } = {}) {
  const now = Date.now();
  const cacheInfo = getLatestMetricsCache();
  if (cacheInfo.cache && now - cacheInfo.time < cacheInfo.ttl) {
    return extractTimestampsFromMetricsCache(cacheInfo.cache, servers);
  }
  const collected = new Map();
  try {
    const targetServers = servers ?? await getAllServers(db);
    if (targetServers.length === 0) return collected;
    await ensureLatestSnapshotTable(db).catch(() => null);
    const ids = targetServers.map(server => server.id);
    // No catch here: a failed snapshot query must surface as null
    // (skip offline check), never as "every server offline".
    const { results } = await db.prepare(
      `SELECT server_id, timestamp FROM ${LATEST_SNAPSHOT_TABLE}
       WHERE server_id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
    for (const row of results || []) collected.set(row.server_id, Number(row.timestamp));
    // Pre-migration servers without a snapshot: legacy raw fallback.
    let rawFailures = 0;
    for (const server of targetServers) {
      if (collected.has(server.id)) continue;
      try {
        const metrics = await getLatestMetricsFromRaw(db, server.id, server);
        if (metrics) collected.set(server.id, metrics.timestamp);
      } catch { rawFailures++; }
    }
    if (collected.size === 0 && rawFailures > 0) {
      throw new Error('latest timestamp lookup failed for all servers');
    }
    return collected;
  } catch (e) {
    console.error('获取所有服务器最新时间戳失败:', e);
    return cacheInfo.cache ? extractTimestampsFromMetricsCache(cacheInfo.cache, servers) : null;
  }
}

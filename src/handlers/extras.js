// Wafy fork extras: SMART/systemd/Docker sidecar data, HTTP service monitors,
// public status page, WhatsApp alert channel. Additive D1 tables only.
import { sendNotification, getAlertChannelStatus } from '../services/notification.js';
import { loadSettings, loadSiteSettings } from '../utils/settings.js';
import { checkAuth, checkViewerAuth, getAuthenticatedUser, hasAppPasswordAccess } from '../middleware/auth.js';
import { isServerPaused, verifyApiToken } from '../services/beszelStore.js';
import { sendAlertNotification } from './beszelBackend.js';
import {
  validateMonitorInput, parseMonitorConfig, checkMonitor, fetchCertExpiry,
  certWarnThreshold, renderMonitorMessage, uptimePct,
} from '../services/uptimeMonitors.js';
import { fetchHistory, forwardHistory, historyConfigured, historyQuery } from '../services/historyHome.js';
import { rawPruneEnabled } from '../database/historyRollup.js';

const json = (obj, status = 200, extraHeaders = {}) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extraHeaders } });
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const extrasTablesReadyByDb = new WeakMap();
let extrasListCache = { at: 0, data: null };
// SMART history/daily change hourly/daily; rebuilding them on every
// extras poll scanned ~850 rows/min with a tab open (D1 budget).
let smartListCache = { at: 0, history: null, daily: null, source: 'd1-fallback' };
export function ensureExtrasTables(db) {
  // Memoized per DB/isolate: previously 6 DDL statements ran every cron
  // minute and on every extras/status request.
  let extrasTablesReady = extrasTablesReadyByDb.get(db);
  if (!extrasTablesReady) {
    extrasTablesReady = (async () => { await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS server_extras (server_id TEXT PRIMARY KEY, data TEXT, updated_at INTEGER)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS extras_alert_state (key TEXT PRIMARY KEY, state TEXT, updated_at INTEGER)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS service_monitors (id TEXT PRIMARY KEY, name TEXT, url TEXT, keyword TEXT DEFAULT '', interval_min INTEGER DEFAULT 5, enabled INTEGER DEFAULT 1, last_status TEXT DEFAULT 'unknown', last_checked INTEGER DEFAULT 0, last_latency INTEGER DEFAULT 0, last_error TEXT DEFAULT '')`),
    db.prepare(`CREATE TABLE IF NOT EXISTS service_checks (id INTEGER PRIMARY KEY AUTOINCREMENT, monitor_id TEXT, ts INTEGER, ok INTEGER, latency INTEGER, error TEXT)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_service_checks ON service_checks(monitor_id, ts)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS service_incidents (id INTEGER PRIMARY KEY AUTOINCREMENT, monitor_id TEXT, started_at INTEGER, ended_at INTEGER, error TEXT)`),
    // Docker control queue + audit log (rows are kept, never pruned here).
    db.prepare(`CREATE TABLE IF NOT EXISTS docker_commands (id TEXT PRIMARY KEY, server_id TEXT, container TEXT, action TEXT, status TEXT, requested_at INTEGER, claimed_at INTEGER, finished_at INTEGER, result TEXT, requested_by TEXT)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_docker_commands_server_status ON docker_commands(server_id, status)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS smart_history (id INTEGER PRIMARY KEY AUTOINCREMENT, server_id TEXT, device TEXT, ts INTEGER, temp_c REAL, wear_pct REAL, power_on_hours INTEGER)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_smart_history ON smart_history(server_id, device, ts)`),
    // Uptime aggregate: monitorsWithUptime used to COUNT/SUM 30 days of
    // service_checks per monitor (~8.6k rows each at 5-min interval) on
    // every cache refresh; /status is public, so steady polling alone
    // could burn millions of rows read/day. Daily buckets keep it <=31
    // rows per monitor. Maintained incrementally in runServiceChecks.
    db.prepare(`CREATE TABLE IF NOT EXISTS service_checks_daily (monitor_id TEXT NOT NULL, day_ts INTEGER NOT NULL, total INTEGER NOT NULL DEFAULT 0, ok_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (monitor_id, day_ts))`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_service_incidents_monitor ON service_incidents(monitor_id, started_at)`),
    // Commands list (WHERE server_id ORDER BY requested_at LIMIT 20) and
    // the audit log grows forever; (server_id, status) cannot serve it.
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_docker_commands_server_requested ON docker_commands(server_id, requested_at)`),
    // (server_id, device, ts) cannot range-filter ts across devices; the
    // extras-list window query needs (server_id, ts).
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_smart_history_server_ts ON smart_history(server_id, ts)`),
    // Per-container history points (one per container per 5-min report,
    // pruned >30d by the hourly retention sweep). (server_id, ts) serves
    // the chart query; (ts) serves the global retention delete.
    db.prepare(`CREATE TABLE IF NOT EXISTS container_history (server_id TEXT, name TEXT, ts INTEGER, cpu_pct REAL, mem_mb REAL, net_rx INTEGER, net_tx INTEGER, status_up INTEGER)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_container_history_server_ts ON container_history(server_id, ts)`),
    // Per-user UI settings (Beszel user settings), keyed by JWT sub.
    db.prepare(`CREATE TABLE IF NOT EXISTS user_settings (user_id TEXT PRIMARY KEY, settings TEXT, updated_at INTEGER)`),
    // Retention deletes filter by age alone; existing composite indexes
    // cannot range-serve that.
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_docker_commands_requested ON docker_commands(requested_at)`),
    // Tuya smart-plug power (agent reports 30s, history 1 point/min; ~1.4k
    // rows/day, pruned >90d). Latest kept apart from server_extras so a
    // full extras report can never wipe it, and so power stays readable
    // while the server itself is down.
    db.prepare(`CREATE TABLE IF NOT EXISTS power_latest (server_id TEXT PRIMARY KEY, data TEXT, updated_at INTEGER)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS power_history (server_id TEXT, ts INTEGER, power_w REAL, voltage_v REAL, current_ma REAL, switch_on INTEGER, online INTEGER)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_power_history_server_ts ON power_history(server_id, ts)`),
    // Uptime-Kuma-style: maintenance windows + status-page announcements.
    db.prepare(`CREATE TABLE IF NOT EXISTS power_daily (server_id TEXT NOT NULL, day_ts INTEGER NOT NULL, sum_w REAL NOT NULL DEFAULT 0, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (server_id, day_ts))`),
    db.prepare(`CREATE TABLE IF NOT EXISTS smart_daily (server_id TEXT NOT NULL, device TEXT NOT NULL, day_ts INTEGER NOT NULL, wear_pct REAL, temp_c REAL, tbw_bytes INTEGER, tbr_bytes INTEGER, PRIMARY KEY (server_id, device, day_ts))`),
    db.prepare(`CREATE TABLE IF NOT EXISTS maintenance_windows (id TEXT PRIMARY KEY, title TEXT, starts_at INTEGER, ends_at INTEGER, monitor_ids TEXT DEFAULT '', created_at INTEGER)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS status_announcements (id TEXT PRIMARY KEY, title TEXT, body TEXT DEFAULT '', level TEXT DEFAULT 'info', starts_at INTEGER DEFAULT 0, ends_at INTEGER DEFAULT 0, created_at INTEGER)`),
  ]);
    // Lazy migration: generic commands (docker|systemd) reuse
    // docker_commands; `container` column stores the target for both.
    // PRAGMA-guarded so warm DBs pay one tiny read, no failed-DDL write.
    try {
      const { results } = await db.prepare('PRAGMA table_info(docker_commands)').all();
      if (results.length && !results.some(r => r.name === 'kind')) {
        await db.prepare(`ALTER TABLE docker_commands ADD COLUMN kind TEXT DEFAULT 'docker'`).run();
      }
    } catch { /* kind column assumed present / DDL raced */ }
    try {
      const { results } = await db.prepare('PRAGMA table_info(smart_history)').all();
      for (const col of ['tbw_bytes', 'tbr_bytes']) {
        if (results.length && !results.some(r => r.name === col)) {
          await db.prepare(`ALTER TABLE smart_history ADD COLUMN ${col} INTEGER`).run();
        }
      }
    } catch { /* columns assumed present / DDL raced */ }
    try {
      const { results } = await db.prepare('PRAGMA table_info(service_monitors)').all();
      const have = new Set(results.map(r => r.name));
      const cols = {
        type: "TEXT DEFAULT 'http'", config: "TEXT DEFAULT '{}'", tags: "TEXT DEFAULT ''",
        group_name: "TEXT DEFAULT ''", retries: 'INTEGER DEFAULT 0',
        timeout_s: 'INTEGER DEFAULT 15', fail_count: 'INTEGER DEFAULT 0',
        push_token: "TEXT DEFAULT ''", cert_expiry: 'INTEGER',
        cert_checked: 'INTEGER DEFAULT 0', cert_notified: "TEXT DEFAULT ''",
      };
      for (const [col, def] of Object.entries(cols))
        if (results.length && !have.has(col))
          await db.prepare(`ALTER TABLE service_monitors ADD COLUMN ${col} ${def}`).run();
      await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_service_monitors_push ON service_monitors(push_token) WHERE push_token <> ''").run();
    } catch { /* columns assumed present / DDL raced */ }
    // D1 budget (<=10% free tier): ts-only indexes cost +1 written row per
    // insert/delete; retention deletes are per-server via composite indexes.
    await db.batch([
      db.prepare('DROP INDEX IF EXISTS idx_container_history_ts'),
      db.prepare('DROP INDEX IF EXISTS idx_smart_history_ts'),
      db.prepare('DROP INDEX IF EXISTS idx_power_history_ts'),
    ]).catch(() => {});
    await backfillServiceChecksDaily(db); await backfillPowerDaily(db); await backfillSmartDaily(db); await seedMonitors(db); })().catch(err => {
      // D1 unavailable (daily quota): do not block home-history proxy
      // paths; D1-backed handlers fail on their own queries -> 503.
      extrasTablesReadyByDb.delete(db);
      console.error('[extras] ensure tables failed, continuing', err?.message || err);
    });
    extrasTablesReadyByDb.set(db, extrasTablesReady);
  }
  return extrasTablesReady;
}

// One-time backfill of service_checks_daily from existing raw checks
// (single scan, ~43k rows for 5 monitors), guarded by a flag row so cold
// isolates afterwards only read that one PK row.
async function backfillServiceChecksDaily(db) {
  const flag = await db.prepare(
    "SELECT state FROM extras_alert_state WHERE key='service_checks_daily_v1'"
  ).first().catch(() => null);
  if (flag) return;
  await db.batch([
    db.prepare(`INSERT INTO service_checks_daily(monitor_id, day_ts, total, ok_count)
      SELECT monitor_id, CAST(ts / 86400000 AS INTEGER) * 86400000, COUNT(*), SUM(ok)
      FROM service_checks GROUP BY monitor_id, 2
      ON CONFLICT(monitor_id, day_ts) DO UPDATE SET total=excluded.total, ok_count=excluded.ok_count`),
    db.prepare(`INSERT INTO extras_alert_state(key,state,updated_at) VALUES('service_checks_daily_v1','done',?)
      ON CONFLICT(key) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at`).bind(Date.now()),
  ]);
}

async function backfillPowerDaily(db) {
  const flag = await db.prepare("SELECT state FROM extras_alert_state WHERE key='power_daily_v1'").first().catch(() => null);
  if (flag) return;
  await db.batch([
    db.prepare(`INSERT INTO power_daily(server_id,day_ts,sum_w,n)
      SELECT server_id, CAST(ts/86400000 AS INTEGER)*86400000, SUM(COALESCE(power_w,0)), COUNT(power_w)
      FROM power_history GROUP BY server_id,2
      ON CONFLICT(server_id,day_ts) DO UPDATE SET sum_w=excluded.sum_w,n=excluded.n`),
    db.prepare(`INSERT INTO extras_alert_state(key,state,updated_at) VALUES('power_daily_v1','done',?)
      ON CONFLICT(key) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at`).bind(Date.now()),
  ]);
}
async function backfillSmartDaily(db) {
  const flag = await db.prepare("SELECT state FROM extras_alert_state WHERE key='smart_daily_v1'").first().catch(() => null);
  if (flag) return;
  await db.batch([
    db.prepare(`INSERT INTO smart_daily(server_id,device,day_ts,wear_pct,temp_c,tbw_bytes,tbr_bytes)
      SELECT server_id,device,CAST(ts/86400000 AS INTEGER)*86400000,MAX(wear_pct),MAX(temp_c),MAX(tbw_bytes),MAX(tbr_bytes)
      FROM smart_history GROUP BY server_id,device,3
      ON CONFLICT(server_id,device,day_ts) DO UPDATE SET wear_pct=excluded.wear_pct,temp_c=excluded.temp_c,tbw_bytes=excluded.tbw_bytes,tbr_bytes=excluded.tbr_bytes`),
    db.prepare(`INSERT INTO extras_alert_state(key,state,updated_at) VALUES('smart_daily_v1','done',?)
      ON CONFLICT(key) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at`).bind(Date.now()),
  ]);
}

// Returns true when delivered (or no channel configured: nothing to retry).
// Channel-aware: enabled notification_channels win, else legacy + WhatsApp.
async function notify(env, msg) {
  const settings = await loadSettings(env.DB);
  try {
    const err = await sendAlertNotification(env, settings, msg, {});
    if (err) { console.warn('[extras] notify failed'); return false; }
    return true;
  } catch (e) { console.warn('[extras] notify', e.message); return false; }
}

async function alertOnTransition(env, key, bad, msgBad, msgGood) {
  const row = await env.DB.prepare('SELECT state FROM extras_alert_state WHERE key=?').bind(key).first();
  const prev = row?.state || 'ok';
  const next = bad ? 'bad' : 'ok';
  if (prev !== next) {
    // Mark state only after successful delivery, so a failed send is
    // retried on the next collector report instead of being lost.
    if (await notify(env, bad ? msgBad : msgGood)) {
      await env.DB.prepare('INSERT INTO extras_alert_state(key,state,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at').bind(key, next, Date.now()).run();
    }
  }
}

const numOrNull = v => (v == null || v === '' || Number.isNaN(Number(v))) ? null : Number(v);
const strCap = (v, n) => String(v ?? '').slice(0, n);

// Container snapshot sanitization: keep known fields only, typed + capped.
// mem_mb falls back to parsing the legacy `mem` string ("123MiB / 7.6GiB")
// so old collectors still feed container_history.
function parseMemString(mem) {
  const m = String(mem || '').match(/([\d.]+)\s*([KMGT]i?B)?\s*\/\s*([\d.]+)\s*([KMGT]i?B)?/i);
  if (!m) return {};
  const toMb = (v, u) => {
    const mult = { b: 1 / 1048576, kb: 1 / 1024, kib: 1 / 1024, mb: 1, mib: 1, gb: 1024, gib: 1024, tb: 1048576, tib: 1048576 };
    return Math.round(Number(v) * (mult[String(u || 'MiB').toLowerCase()] ?? 1) * 10) / 10;
  };
  return { mem_mb: toMb(m[1], m[2]), mem_limit_mb: toMb(m[3], m[4]) };
}
export function sanitizeContainers(list) {
  const out = [], seen = new Set();
  for (const c of (Array.isArray(list) ? list.slice(0, 128) : [])) {
    if (!c || typeof c !== 'object') continue;
    const name = strCap(c.name, 128).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const parsed = parseMemString(c.mem);
    out.push({
      name,
      status: strCap(c.status, 128),
      health: strCap(c.health, 32),
      cpu_pct: numOrNull(c.cpu_pct),
      mem: strCap(c.mem, 64),
      image: strCap(c.image, 256),
      ports: Array.isArray(c.ports)
        ? c.ports.slice(0, 16).map(x => strCap(x, 64)).join(', ').slice(0, 512)
        : strCap(c.ports, 512),
      stack: strCap(c.stack, 128),
      mem_mb: numOrNull(c.mem_mb) ?? parsed.mem_mb ?? null,
      mem_limit_mb: numOrNull(c.mem_limit_mb) ?? parsed.mem_limit_mb ?? null,
      net_rx: numOrNull(c.net_rx),
      net_tx: numOrNull(c.net_tx),
      block_read: numOrNull(c.block_read),
      block_write: numOrNull(c.block_write),
      pids: numOrNull(c.pids),
      state: strCap(c.state, 32),
      started_at: strCap(c.started_at, 40),
    });
  }
  return out;
}
export function sanitizePackageUpdates(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { count: 0, packages: [] };
  const packages = (Array.isArray(v.packages) ? v.packages : [])
    .slice(0, 100).map(x => strCap(x, 128)).filter(Boolean);
  const count = Math.max(0, Math.round(Number(v.count) || 0));
  return { count: Math.max(count, packages.length), packages };
}

// Phase 1: sidecar POST /api/extras/report {id, secret, smart:[], systemd_failed:[], containers:[]}
export async function handleExtrasReport(request, env, ctx = null) {
  await ensureExtrasTables(env.DB);
  let data; try { data = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
  if (!data.id || data.secret !== env.API_SECRET) return json({ error: 'unauthorized' }, 401);
  if (data.light) {
    // 30s container-only refresh: merge into existing snapshot, no
    // history/alert writes (1 D1 read + 1 write per report).
    const row = await env.DB.prepare('SELECT data,updated_at FROM server_extras WHERE server_id=?').bind(String(data.id)).first().catch(() => null);
    if (!row) return json({ ok: true, skipped: 'no snapshot yet' });
    // D1 budget: light reports arrive every 30s; persisting each costs
    // 2,880 writes/day. Snapshot freshness of 5 min is enough for the UI
    // (it polls extras every 60s); power still records on its own cadence.
    if (Date.now() - (row.updated_at || 0) < 290000) {
      if (data.power) await recordPower(env.DB, String(data.id), data.power, Date.now(), env, ctx).catch(e => console.warn('[extras] power', e.message));
      return json({ ok: true, light: true, throttled: true });
    }
    let existing = {}; try { existing = JSON.parse(row.data || '{}'); } catch { /* fresh */ }
    existing.containers = sanitizeContainers(data.containers);
    existing.containers_sampled_at = Date.now();
    if (data.power) await recordPower(env.DB, String(data.id), data.power, Date.now(), env, ctx).catch(e => console.warn('[extras] power', e.message));
    await env.DB.prepare('UPDATE server_extras SET data=?,updated_at=? WHERE server_id=?')
      .bind(JSON.stringify(existing), Date.now(), String(data.id)).run();
    return json({ ok: true, light: true });
  }
  const arr = (v, n) => Array.isArray(v) ? v.slice(0, n) : [];
  const clean = {
    // Strip serial numbers defensively; cap the attribute table per disk.
    smart: arr(data.smart, 32).filter(d => d && typeof d === 'object' && (d.model || d.temp_c != null || d.power_on_hours != null))
      .map(d => { const { serial_number, serial, ...rest } = d; if (Array.isArray(rest.attributes)) rest.attributes = rest.attributes.slice(0, 64); return rest; }),
    systemd_failed: arr(data.systemd_failed, 64),
    containers: sanitizeContainers(data.containers),
    package_updates: sanitizePackageUpdates(data.package_updates),
    hostname: String(data.hostname || '').slice(0, 128),
    top_cpu: arr(data.top_cpu, 8),
    top_mem: arr(data.top_mem, 8),
    process_count: Number(data.process_count) || 0,
    connections: (data.connections && typeof data.connections === 'object') ? {
      total: Number(data.connections.total) || 0,
      states: data.connections.states || {},
      top_remote: arr(data.connections.top_remote, 8),
      top_process: arr(data.connections.top_process, 8),
    } : null,
    cpu_cores_pct: arr(data.cpu_cores_pct, 64),
    temperatures: arr(data.temperatures, 16),
    mem_mb: (data.mem_mb && typeof data.mem_mb === 'object') ? data.mem_mb : {},
    mounts: arr(data.mounts, 16),
    interfaces: arr(data.interfaces, 16),
    uptime_s: Number(data.uptime_s) || 0,
    // Beszel-style collector additions (additive; old collectors omit them).
    systemd_services: arr(data.systemd_services, 40),
    systemd_summary: (data.systemd_summary && typeof data.systemd_summary === 'object') ? {
      running: Number(data.systemd_summary.running) || 0,
      failed: Number(data.systemd_summary.failed) || 0,
    } : null,
    gpus: arr(data.gpus, 8),
    interfaces_detail: arr(data.interfaces_detail, 16),
    disk_io: arr(data.disk_io, 16),
    zfs_pools: arr(data.zfs_pools, 8),
    proxmox: (data.proxmox && typeof data.proxmox === 'object') ? {
      guests: arr(data.proxmox.guests, 64),
      running: Number(data.proxmox.running) || 0,
      total: Number(data.proxmox.total) || 0,
    } : null,
  };
  const now = Date.now();
  extrasListCache = { at: 0, data: null }; // full report: refresh list once
  await env.DB.prepare('INSERT INTO server_extras(server_id,data,updated_at) VALUES(?,?,?) ON CONFLICT(server_id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at')
    .bind(String(data.id), JSON.stringify(clean), now).run();
  if (data.power) await recordPower(env.DB, String(data.id), data.power, now, env, ctx).catch(e => console.warn('[extras] power', e.message));
  await recordSmartHistory(env.DB, String(data.id), clean.smart, now);
  // Container detail history: collector dual-writes locally at home;
  // the Worker no longer inserts container_history rows into D1.
  const srv = await env.DB.prepare('SELECT name FROM servers WHERE id=?').bind(String(data.id)).first().catch(() => null);
  const name = srv?.name || clean.hostname || data.id;
  if (await isServerPaused(env.DB, String(data.id))) return json({ ok: true, paused: true });
  const badDisks = clean.smart.filter(d => d && d.healthy === false);
  await alertOnTransition(env, `smart:${data.id}`, badDisks.length > 0,
    `⚠️ SMART gagal di ${name}: ${badDisks.map(d => d.device).join(', ')}`, `✅ SMART pulih di ${name}`);
  await alertOnTransition(env, `systemd:${data.id}`, clean.systemd_failed.length > 0,
    `⚠️ systemd failed di ${name}: ${clean.systemd_failed.join(', ')}`, `✅ systemd pulih di ${name}`);
  const badC = clean.containers.filter(c => c && (c.health === 'unhealthy' || (c.status && !String(c.status).startsWith('Up'))));
  await alertOnTransition(env, `docker:${data.id}`, badC.length > 0,
    `⚠️ Container bermasalah di ${name}: ${badC.map(c => c.name).join(', ')}`, `✅ Container pulih di ${name}`);
  return json({ ok: true });
}


// SMART detail history lives at home (collector dual-write); D1 keeps
// only the daily aggregate. At most one daily upsert per disk per hour
// per isolate (cold isolates may write once extra, still bounded).
const lastSmartDailyByDb = new WeakMap();
async function recordSmartHistory(db, serverId, smart, now) {
  const num = v => (v == null || Number.isNaN(Number(v))) ? null : Number(v);
  let lastByKey = lastSmartDailyByDb.get(db);
  if (!lastByKey) { lastByKey = new Map(); lastSmartDailyByDb.set(db, lastByKey); }
  try {
    for (const d of smart) {
      const device = String(d.device || '').slice(0, 64);
      if (!device) continue;
      const key = `${serverId}:${device}`;
      if (now - (lastByKey.get(key) || 0) < 3600000) continue;
      lastByKey.set(key, now);
      await db.prepare(`INSERT INTO smart_daily(server_id,device,day_ts,wear_pct,temp_c,tbw_bytes,tbr_bytes) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(server_id,device,day_ts) DO UPDATE SET
          wear_pct=MAX(COALESCE(wear_pct,0),COALESCE(excluded.wear_pct,0)),
          temp_c=MAX(COALESCE(temp_c,0),COALESCE(excluded.temp_c,0)),
          tbw_bytes=MAX(COALESCE(tbw_bytes,0),COALESCE(excluded.tbw_bytes,0)),
          tbr_bytes=MAX(COALESCE(tbr_bytes,0),COALESCE(excluded.tbr_bytes,0))`)
        .bind(serverId, device, Math.floor(now/86400000)*86400000, num(d.wear_pct), num(d.temp_c), num(d.tbw_bytes), num(d.tbr_bytes)).run();
    }
  } catch (e) { console.warn('[extras] smart_daily', e.message); }
}

// Read access for extras data: public site, any logged-in user
// (admin|viewer), app password, or read-only cfsm_ API token.
async function canReadExtras(request, env, sys) {
  if (sys?.is_public === 'true') return true;
  if (await checkViewerAuth(request, env, sys)) return true;
  if (hasAppPasswordAccess(request, sys)) return true;
  return Boolean(await verifyApiToken(request, env.DB));
}

// --- Tuya smart-plug power (monitor-only; no on/off control here) ---
export function sanitizePower(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const w = numOrNull(v.power_w), volt = numOrNull(v.voltage_v), ma = numOrNull(v.current_ma);
  if (w == null && volt == null && v.online == null && v.switch_on == null) return null;
  return {
    power_w: w == null ? null : Math.max(0, Math.min(10000, w)),
    voltage_v: volt == null ? null : Math.max(0, Math.min(400, volt)),
    current_ma: ma == null ? null : Math.max(0, Math.min(100000, ma)),
    switch_on: v.switch_on == null ? null : Boolean(v.switch_on),
    online: v.online == null ? null : Boolean(v.online),
    relay_status: strCap(v.relay_status, 16),
    plug_name: strCap(v.plug_name, 64),
    source: strCap(v.source, 32) || 'tuya',
  };
}

// Store latest + at most one history point per minute per server.
const lastPowerDailyByDb = new WeakMap();
export async function recordPower(db, serverId, rawPower, now = Date.now(), env = null, ctx = null) {
  const power = sanitizePower(rawPower);
  if (!power) return null;
  // Keep identity fields when a later report omits them.
  const prev = await db.prepare('SELECT data,updated_at FROM power_latest WHERE server_id=?').bind(serverId).first().catch(() => null);
  let prevPower = null;
  if (prev) { try { prevPower = JSON.parse(prev.data || '{}');
    power.plug_name ||= prevPower.plug_name || ''; power.relay_status ||= prevPower.relay_status || ''; } catch { /* ignore */ } }
  // D1 budget: agent reports every 30s but the plug value often freezes
  // for long stretches; rewriting identical latest rows cost 2,880
  // writes/day. Write only on change, or every 5 min as a heartbeat.
  const changed = !prevPower || ['power_w','voltage_v','current_ma','switch_on','online']
    .some(k => prevPower[k] !== power[k]);
  if (changed || now - (prev?.updated_at || 0) >= 300000) {
    await db.prepare('INSERT INTO power_latest(server_id,data,updated_at) VALUES(?,?,?) ON CONFLICT(server_id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at')
      .bind(serverId, JSON.stringify(power), now).run();
  }
  // Power detail history lives at home; forward every report there
  // (home dedups/throttles). D1 keeps power_latest + power_daily only.
  forwardHistory(env, '/ingest/power', {
    server_id: serverId, ts: now,
    power_w: power.power_w, voltage_v: power.voltage_v,
    current_ma: power.current_ma, switch_on: power.switch_on,
    online: power.online
  }, ctx);
  let lastDaily = lastPowerDailyByDb.get(db);
  if (!lastDaily) { lastDaily = new Map(); lastPowerDailyByDb.set(db, lastDaily); }
  if (now - (lastDaily.get(serverId) || 0) >= 290000) {
    lastDaily.set(serverId, now);
    await db.prepare(`INSERT INTO power_daily(server_id,day_ts,sum_w,n) VALUES(?,?,?,?)
      ON CONFLICT(server_id,day_ts) DO UPDATE SET sum_w=sum_w+excluded.sum_w,n=n+excluded.n`)
      .bind(serverId, Math.floor(now/86400000)*86400000, power.power_w || 0, power.power_w == null ? 0 : 1).run();
  }
  return power;
}

// POST /api/power/report {id, secret, power:{...}} — same collector
// secret as extras. Primary path is the server agent (extras report,
// full + 30s light); this endpoint stays for manual/legacy collectors.
export async function handlePowerReport(request, env, ctx = null) {
  await ensureExtrasTables(env.DB);
  let data; try { data = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
  // Collector secret in body, or Authorization: Bearer <secret> so the
  // VM collector can use a Secure Vault surrogate and never hold it.
  const bearer = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!data.id || !env.API_SECRET || (data.secret !== env.API_SECRET && bearer !== env.API_SECRET))
    return json({ error: 'unauthorized' }, 401);
  const power = await recordPower(env.DB, String(data.id), data.power || data, Date.now(), env, ctx);
  if (!power) return json({ error: 'power tidak valid' }, 400);
  return json({ ok: true, power });
}

// kWh estimate by integrating sampled watts (avg W x covered hours).
// Coverage capped at the window so sparse data never inflates it.
export function estimateKwh(avgW, points, windowHours, sampleMinutes = 1) {
  if (avgW == null || !points) return null;
  const coveredHours = Math.min(windowHours, points * sampleMinutes / 60);
  return Math.round(avgW * coveredHours / 10) / 100; // kWh, 2dp
}
export const POWER_TARIFF_IDR_PER_KWH = 1445; // PLN R-1 estimate, labelled as estimate in UI

const powerSummaryCache = new Map();
async function powerSummary(db, serverId, now = Date.now()) {
  // Was: AVG over up to 43,200 raw rows (30d at 1/min) on EVERY history
  // poll (60s) = tens of millions of rows read/day. Daily aggregate
  // reads <=31 rows; result cached 5 min per isolate on top.
  const hit = powerSummaryCache.get(serverId);
  if (hit && now - hit.at < 300000) return hit.data;
  const out = {};
  const { results: days } = await db.prepare(
    'SELECT day_ts,sum_w,n FROM power_daily WHERE server_id=? AND day_ts>=? ORDER BY day_ts')
    .bind(serverId, Math.floor((now - 30*86400000)/86400000)*86400000).all().catch(() => ({ results: [] }));
  const agg = (fromDay) => days.filter(d => d.day_ts >= fromDay)
    .reduce((a,d) => ({ sum: a.sum + d.sum_w, n: a.n + d.n }), { sum: 0, n: 0 });
  for (const [key, hours] of [['kwh_24h', 24], ['kwh_30d', 720]]) {
    const a = agg(Math.floor((now - hours*3600000)/86400000)*86400000);
    out[key] = a.n ? estimateKwh(a.sum / a.n, Math.min(a.n * 5, hours*60), hours) : null;
    out[key + '_points'] = a.n;
  }
  out.tariff_idr_per_kwh = POWER_TARIFF_IDR_PER_KWH;
  out.cost_30d_idr = out.kwh_30d == null ? null : Math.round(out.kwh_30d * POWER_TARIFF_IDR_PER_KWH);
  powerSummaryCache.set(serverId, { at: now, data: out });
  return out;
}

// GET /api/power/history?server_id=&hours= (read auth like /api/extras)
// Bucket-downsampled: <=~180 points regardless of window.
const powerHistoryCache = new Map();
export async function handlePowerHistory(request, env, sys) {
  await ensureExtrasTables(env.DB);
  if (!await canReadExtras(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  const url = new URL(request.url);
  const serverId = url.searchParams.get('server_id') || '';
  if (!serverId) return json({ error: 'server_id wajib' }, 400);
  const hours = Number(url.searchParams.get('hours') ?? 24);
  if (!Number.isFinite(hours) || hours < 1 || hours > 720) return json({ error: 'hours harus 1-720' }, 400);
  const cacheKey = serverId + ':' + hours;
  const hit = powerHistoryCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 290000)
    return json(hit.data, 200, { 'X-History-Source': hit.data.source || 'd1-fallback' });
  const bucket = Math.max(300000, Math.ceil(hours * 3600000 / 180 / 60000) * 60000);
  const latest = await env.DB.prepare('SELECT data,updated_at FROM power_latest WHERE server_id=?').bind(serverId).first().catch(() => null);
  const latestPayload = latest ? { ...JSON.parse(latest.data || '{}'), updated_at: latest.updated_at } : null;
  if (historyConfigured(env)) {
    try {
      const data = await fetchHistory(env, '/history/power' + historyQuery({ server_id: serverId, hours }));
      if (!Array.isArray(data?.points)) throw new Error('history home: points missing');
      const payload = { server_id: serverId, hours, bucket_ms: bucket, points: data.points,
        latest: latestPayload, summary: await powerSummary(env.DB, serverId), source: 'home' };
      powerHistoryCache.set(cacheKey, { at: Date.now(), data: payload });
      return json(payload, 200, { 'X-History-Source': 'home' });
    } catch (e) { console.warn('[power-history] home failed, D1 fallback', e?.message || e); }
  }
  const { results } = await env.DB.prepare(
    `SELECT CAST(ts / ? AS INTEGER) * ? AS ts, AVG(power_w) power_w, AVG(voltage_v) voltage_v,
       AVG(current_ma) current_ma, MIN(online) online, MIN(switch_on) switch_on
     FROM power_history WHERE server_id=? AND ts>=?
     GROUP BY CAST(ts / ? AS INTEGER) ORDER BY ts ASC LIMIT 500`)
    .bind(bucket, bucket, serverId, Date.now() - hours * 3600000, bucket).all();
  const payload = { server_id: serverId, hours, bucket_ms: bucket, points: results,
    latest: latestPayload, summary: await powerSummary(env.DB, serverId), source: 'd1-fallback' };
  powerHistoryCache.set(cacheKey, { at: Date.now(), data: payload });
  return json(payload, 200, { 'X-History-Source': 'd1-fallback' });
}

export async function handleExtrasList(request, env, sys) {
  await ensureExtrasTables(env.DB);
  if (!await canReadExtras(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  // Same payload for every reader; UI polls every 30-60s per open tab.
  if (extrasListCache.data && Date.now() - extrasListCache.at < 110000) return json(extrasListCache.data, 200, { 'X-History-Source': extrasListCache.data.source || 'd1-fallback' });
  const { results } = await env.DB.prepare('SELECT e.server_id,e.data,e.updated_at,s.name FROM server_extras e LEFT JOIN servers s ON s.id=e.server_id').all();
  if (smartListCache.history && Date.now() - smartListCache.at < 600000) {
    const powerById = {};
    try {
      const { results: prows } = await env.DB.prepare('SELECT server_id,data,updated_at FROM power_latest').all();
      for (const pr of prows) powerById[pr.server_id] = { ...JSON.parse(pr.data || '{}'), updated_at: pr.updated_at };
    } catch (e) { console.warn('[extras] power_latest', e.message); }
    const seen = new Set(results.map(r => r.server_id));
    const extraPowerOnly = Object.keys(powerById).filter(id => !seen.has(id))
      .map(id => ({ id, name: id, updated_at: powerById[id].updated_at, power: powerById[id], smart_history: {}, smart_daily: {} }));
    const payload = { source: smartListCache.source || 'd1-fallback', servers: [...results.map(r => ({ id: r.server_id, name: r.name || r.server_id, updated_at: r.updated_at, ...JSON.parse(r.data || '{}'), power: powerById[r.server_id] || null, smart_history: smartListCache.history[r.server_id] || {}, smart_daily: smartListCache.daily[r.server_id] || {} })), ...extraPowerOnly] };
    extrasListCache = { at: Date.now(), data: payload };
    return json(payload, 200, { 'X-History-Source': payload.source });
  }
  // Latest 96 points per device (~4 days hourly), oldest first for
  // charting. Home first; per-server D1 fallback while home is down.
  const history = {};
  let smartSource = 'd1-fallback';
  let fallbackIds = results.map(r => r.server_id);
  if (results.length && historyConfigured(env)) {
    const homeResults = await Promise.all(results.map(async r => {
      try {
        const data = await fetchHistory(env, '/history/smart' + historyQuery({ server_id: r.server_id }));
        if (!data?.devices || typeof data.devices !== 'object') throw new Error('history home: devices missing');
        history[r.server_id] = Object.fromEntries(Object.entries(data.devices).map(([device, points]) => [
          device,
          (Array.isArray(points) ? points : []).slice(-96).map(pt => ({
            ts: pt.ts, temp_c: pt.temp_c ?? null, wear_pct: pt.wear_pct ?? null,
            power_on_hours: pt.power_on_hours ?? null,
            tbw_bytes: pt.tbw_bytes ?? null, tbr_bytes: pt.tbr_bytes ?? null
          }))
        ]));
        return r.server_id;
      } catch (e) {
        console.warn('[extras] smart home failed', r.server_id, e?.message || e);
        return null;
      }
    }));
    const homeIds = new Set(homeResults.filter(Boolean));
    fallbackIds = fallbackIds.filter(id => !homeIds.has(id));
    smartSource = homeIds.size === 0 ? 'd1-fallback'
      : fallbackIds.length === 0 ? 'home' : 'mixed';
  }
  if (fallbackIds.length) {
    try {
      const ids = fallbackIds;
      // Bound the scan: smart_history is never pruned, so an unbounded
      // window query reads every point ever recorded on each dashboard
      // load. 96 hourly points span 4 days; 14 days leaves gap headroom
      // and uses idx_smart_history_server_ts (server_id, ts).
      const since = Date.now() - 14 * 86400000;
      const { results: points } = await env.DB.prepare(
        `SELECT server_id,device,ts,temp_c,wear_pct,power_on_hours,tbw_bytes,tbr_bytes FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY server_id,device ORDER BY ts DESC) rn
           FROM smart_history WHERE server_id IN (${ids.map(() => '?').join(',')}) AND ts >= ?
         ) WHERE rn<=96 ORDER BY server_id,device,ts ASC`).bind(...ids, since).all();
      for (const p of points) {
        ((history[p.server_id] ??= {})[p.device] ??= []).push(
          { ts: p.ts, temp_c: p.temp_c, wear_pct: p.wear_pct, power_on_hours: p.power_on_hours, tbw_bytes: p.tbw_bytes, tbr_bytes: p.tbr_bytes });
      }
    } catch (e) { console.warn('[extras] smart_history list', e.message); }
  }
  // Daily wear/TBW/TBR aggregates (90d, <=90 rows/device) for day-by-day view.
  const daily = {};
  if (results.length) {
    try {
      const ids = results.map(r => r.server_id);
      // Aggregate table: was GROUP BY over 90 days of hourly raw rows
      // (~2,160 rows/device scanned) on every 30s extras poll.
      const { results: days } = await env.DB.prepare(
        `SELECT server_id,device,day_ts,wear_pct,temp_c,tbw_bytes,tbr_bytes
         FROM smart_daily WHERE server_id IN (${ids.map(() => '?').join(',')}) AND day_ts >= ?
         ORDER BY day_ts ASC`)
        .bind(...ids, Date.now() - 90 * 86400000).all();
      for (const d of days) ((daily[d.server_id] ??= {})[d.device] ??= []).push(
        { day_ts: d.day_ts, wear_pct: d.wear_pct, temp_c: d.temp_c, tbw_bytes: d.tbw_bytes, tbr_bytes: d.tbr_bytes });
    } catch (e) { console.warn('[extras] smart daily', e.message); }
  }
  const powerById = {};
  try {
    const { results: prows } = await env.DB.prepare('SELECT server_id,data,updated_at FROM power_latest').all();
    for (const pr of prows) powerById[pr.server_id] = { ...JSON.parse(pr.data || '{}'), updated_at: pr.updated_at };
  } catch (e) { console.warn('[extras] power_latest', e.message); }
  // Servers with power but no extras snapshot (server down, plug alive)
  // still surface so the electricity signal is visible.
  const seen = new Set(results.map(r => r.server_id));
  const extraPowerOnly = Object.keys(powerById).filter(id => !seen.has(id))
    .map(id => ({ id, name: id, updated_at: powerById[id].updated_at, power: powerById[id], smart_history: {}, smart_daily: {} }));
  smartListCache = { at: Date.now(), history, daily, source: smartSource };
  const payload = { source: smartSource, servers: [...results.map(r => ({ id: r.server_id, name: r.name || r.server_id, updated_at: r.updated_at, ...JSON.parse(r.data || '{}'), power: powerById[r.server_id] || null, smart_history: history[r.server_id] || {}, smart_daily: daily[r.server_id] || {} })), ...extraPowerOnly] };
  extrasListCache = { at: Date.now(), data: payload };
  return json(payload, 200, { 'X-History-Source': smartSource });
}

// Command queue: admin queues a command (docker container or systemd
// unit; start/stop/restart/logs/info), the on-server agent polls/claims
// it and posts the result back. docker_commands doubles as the audit
// log; `kind` distinguishes docker|systemd, `container` stores target.
const COMMAND_ACTIONS = new Set(['start', 'stop', 'restart', 'logs', 'info']);
const DOCKER_ACTIONS = new Set(['start', 'stop', 'restart']); // legacy endpoint
const COMMAND_TTL_MS = 5 * 60000;      // pending commands expire after 5 min
const EXTRAS_FRESH_MS = 15 * 60000;    // collector data must be <15 min old
const COMMAND_RESULT_MAX = 20000;      // logs/info payloads
export const DOCKER_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
export const SYSTEMD_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/;

async function expireStaleCommands(db, serverId, now) {
  await db.prepare("UPDATE docker_commands SET status='expired',finished_at=? WHERE server_id=? AND status='pending' AND requested_at<?")
    .bind(now, serverId, now - COMMAND_TTL_MS).run();
}

async function requestedBy(request, env, sys) {
  const user = await getAuthenticatedUser(request, env, sys).catch(() => null);
  return user?.sub ? String(user.sub).slice(0, 64) : 'admin';
}

// Shared queue path for legacy docker command + generic command.
// Returns {command} or {response} (error already shaped).
async function queueCommand(request, env, sys, { serverId, kind, target, action }) {
  const now = Date.now();
  await expireStaleCommands(env.DB, serverId, now);
  const extras = await env.DB.prepare('SELECT data,updated_at FROM server_extras WHERE server_id=?').bind(serverId).first();
  if (!extras || now - (extras.updated_at || 0) > EXTRAS_FRESH_MS)
    return { response: json({ error: 'collector tidak aktif di server ini (data extras basi/tidak ada)', code: 'collector_inactive' }, 409) };
  if (kind === 'docker') {
    let containers = [];
    try { containers = JSON.parse(extras.data || '{}').containers || []; } catch { /* treated as empty */ }
    if (!containers.some(c => c && c.name === target))
      return { response: json({ error: `container ${target} tidak ada di server ini` }, 404) };
  }
  // systemd targets are validated by regex here and by systemctl on the
  // agent; the snapshot only lists top-40 services, so existence in the
  // snapshot is not required.
  const active = await env.DB.prepare(
    "SELECT id FROM docker_commands WHERE server_id=? AND container=? AND COALESCE(kind,'docker')=? AND status IN ('pending','running') LIMIT 1")
    .bind(serverId, target, kind).first();
  if (active) return { response: json({ error: 'sudah ada perintah berjalan untuk target ini', code: 'command_in_progress', id: active.id }, 409) };
  const command = { id: crypto.randomUUID(), server_id: serverId, kind, target, container: target, action, status: 'pending',
    requested_at: now, claimed_at: null, finished_at: null, result: null, requested_by: await requestedBy(request, env, sys) };
  await env.DB.prepare('INSERT INTO docker_commands(id,server_id,container,action,status,requested_at,requested_by,kind) VALUES(?,?,?,?,?,?,?,?)')
    .bind(command.id, serverId, target, action, 'pending', now, command.requested_by, kind).run();
  return { command };
}

// POST /api/extras/docker/command {server_id, container, action} (admin, legacy)
export async function handleDockerCommand(request, env, sys) {
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  await ensureExtrasTables(env.DB);
  let d; try { d = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
  const serverId = String(d.server_id || ''), container = String(d.container || ''), action = String(d.action || '');
  if (!serverId || !container) return json({ error: 'server_id/container wajib' }, 400);
  if (!DOCKER_ACTIONS.has(action)) return json({ error: 'action harus start/stop/restart' }, 400);
  const { command, response } = await queueCommand(request, env, sys, { serverId, kind: 'docker', target: container, action });
  if (response) return response;
  return json({ ok: true, id: command.id, command }, 201);
}

// POST /api/extras/command {server_id, kind:'docker'|'systemd', target,
// action:'logs'|'info'|'start'|'stop'|'restart'} (admin) -> {id,status,...}
export async function handleExtrasCommand(request, env, sys) {
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  await ensureExtrasTables(env.DB);
  let d; try { d = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
  const serverId = String(d.server_id || ''), kind = String(d.kind || ''), action = String(d.action || '');
  let target = String(d.target || d.container || '').trim();
  if (!serverId || !target) return json({ error: 'server_id/target wajib' }, 400);
  if (kind !== 'docker' && kind !== 'systemd') return json({ error: "kind harus 'docker' atau 'systemd'" }, 400);
  if (!COMMAND_ACTIONS.has(action)) return json({ error: 'action harus logs/info/start/stop/restart' }, 400);
  if (kind === 'docker' && !DOCKER_TARGET_RE.test(target))
    return json({ error: 'nama container tidak valid' }, 400);
  if (kind === 'systemd') {
    if (!SYSTEMD_TARGET_RE.test(target) || target.includes('..'))
      return json({ error: 'nama unit systemd tidak valid' }, 400);
    if (!target.endsWith('.service')) target = `${target}.service`;
  }
  const { command, response } = await queueCommand(request, env, sys, { serverId, kind, target, action });
  if (response) return response;
  return json({ ok: true, id: command.id, status: command.status, kind, target, action, server_id: serverId }, 201);
}

// GET /api/extras/command?id= (admin) -> {id,status,result,...}
export async function handleExtrasCommandStatus(request, env, sys) {
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  await ensureExtrasTables(env.DB);
  const id = new URL(request.url).searchParams.get('id') || '';
  if (!id) return json({ error: 'id wajib' }, 400);
  let row = await env.DB.prepare(
    'SELECT id,server_id,container,action,status,requested_at,claimed_at,finished_at,result,requested_by,COALESCE(kind,\'docker\') kind FROM docker_commands WHERE id=?')
    .bind(id).first();
  if (!row) return json({ error: 'perintah tidak ditemukan' }, 404);
  if (row.status === 'pending' && Date.now() - (row.requested_at || 0) > COMMAND_TTL_MS) {
    await expireStaleCommands(env.DB, row.server_id, Date.now());
    row = { ...row, status: 'expired' };
  }
  return json({ ok: true, id: row.id, status: row.status, result: row.result ?? null,
    kind: row.kind, target: row.container, container: row.container, action: row.action,
    server_id: row.server_id, requested_at: row.requested_at, claimed_at: row.claimed_at,
    finished_at: row.finished_at, requested_by: row.requested_by });
}

// GET /api/extras/docker/commands?server_id=... (admin): last 20, newest first.
// Result truncated in the list (logs/info can be 20k); full text via
// GET /api/extras/command?id=.
export async function handleDockerCommandsList(request, env, sys) {
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  await ensureExtrasTables(env.DB);
  const serverId = new URL(request.url).searchParams.get('server_id') || '';
  if (!serverId) return json({ error: 'server_id wajib' }, 400);
  await expireStaleCommands(env.DB, serverId, Date.now());
  const { results } = await env.DB.prepare(
    "SELECT id,server_id,container,action,status,requested_at,claimed_at,finished_at,substr(result,1,500) result,requested_by,COALESCE(kind,'docker') kind FROM docker_commands WHERE server_id=? ORDER BY requested_at DESC LIMIT 20")
    .bind(serverId).all();
  return json({ commands: results.map(r => ({ ...r, target: r.container })) });
}

function agentAuthorized(d, env) {
  return Boolean(env.API_SECRET) && d && d.id && d.secret === env.API_SECRET;
}

// POST /api/extras/commands/poll {id, secret}: claim up to 5 pending
// (all kinds/actions), oldest first.
export async function handleCommandsPoll(request, env) {
  await ensureExtrasTables(env.DB);
  let d; try { d = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
  if (!agentAuthorized(d, env)) return json({ error: 'unauthorized' }, 401);
  const serverId = String(d.id), now = Date.now();
  await expireStaleCommands(env.DB, serverId, now);
  const { results } = await env.DB.prepare(
    "SELECT id,container,action,COALESCE(kind,'docker') kind FROM docker_commands WHERE server_id=? AND status='pending' ORDER BY requested_at ASC LIMIT 5")
    .bind(serverId).all();
  const claimed = [];
  for (const c of results) {
    // Guard on status='pending' so two agents cannot claim the same command.
    const res = await env.DB.prepare("UPDATE docker_commands SET status='running',claimed_at=? WHERE id=? AND status='pending'")
      .bind(now, c.id).run();
    if (res?.meta?.changes === 1)
      claimed.push({ id: c.id, kind: c.kind, target: c.container, container: c.container, action: c.action });
  }
  return json({ ok: true, commands: claimed });
}

// POST /api/extras/commands/result {id, secret, command_id, ok, result}
export async function handleCommandsResult(request, env) {
  await ensureExtrasTables(env.DB);
  let d; try { d = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
  if (!agentAuthorized(d, env)) return json({ error: 'unauthorized' }, 401);
  if (!d.command_id) return json({ error: 'command_id wajib' }, 400);
  const res = await env.DB.prepare("UPDATE docker_commands SET status=?,finished_at=?,result=? WHERE id=? AND server_id=? AND status='running'")
    .bind(d.ok ? 'done' : 'failed', Date.now(), String(d.result ?? '').slice(0, COMMAND_RESULT_MAX), String(d.command_id), String(d.id)).run();
  if (res?.meta?.changes !== 1) {
    const row = await env.DB.prepare('SELECT status FROM docker_commands WHERE id=? AND server_id=?')
      .bind(String(d.command_id), String(d.id)).first();
    if (!row) return json({ error: 'perintah tidak ditemukan untuk server ini' }, 404);
    return json({ error: `perintah sudah berstatus ${row.status}` }, 409);
  }
  return json({ ok: true });
}

// Phase 2: service monitors
const SEED = [
  ['Informatics26', 'https://informatics26.my.id/'], ['MBG Basis Data', 'https://mbg.mahdiwafy.my.id/'],
  ['Cadence', 'https://cadence.mahdiwafy.my.id/'], ['Pegboard', 'https://pegboard.mahdiwafy.my.id/'],
  ['Monitor', 'https://monitor.mahdiwafy.my.id/'],
];
export async function seedMonitors(db) {
  const c = await db.prepare('SELECT COUNT(*) n FROM service_monitors').first();
  if (c.n > 0) return;
  for (const [name, url] of SEED)
    await db.prepare('INSERT INTO service_monitors(id,name,url) VALUES(?,?,?)').bind(crypto.randomUUID(), name, url).run();
}

async function activeMaintenance(db, now = Date.now()) {
  const { results } = await db.prepare(
    'SELECT * FROM maintenance_windows WHERE starts_at<=? AND ends_at>=? ORDER BY starts_at').bind(now, now).all().catch(() => ({ results: [] }));
  return results;
}
function inMaintenance(windows, monitorId) {
  return windows.some(w => {
    const ids = String(w.monitor_ids || '').split(',').map(s => s.trim()).filter(Boolean);
    return !ids.length || ids.includes(monitorId);
  });
}

async function monitorTemplate(env) {
  const s = await loadSettings(env.DB).catch(() => ({}));
  return s.monitor_msg_template || '';
}

// Record one check result + daily aggregate; handle incident/notify
// transitions. Retries: status flips to down only after retries+1
// consecutive failures (each attempt still counts in uptime).
async function recordMonitorResult(env, m, { ok, error, latency }, now, { maintenance = false, template = '', ctx = null } = {}) {
  const failCount = ok ? 0 : (m.fail_count || 0) + 1;
  const confirmedDown = !ok && failCount > (m.retries || 0);
  const status = ok ? 'up' : confirmedDown ? 'down' : (m.last_status === 'down' ? 'down' : 'up');
  // Raw check detail lives at home; D1 keeps monitor state, incidents
  // and the daily uptime aggregate (incremental per check).
  forwardHistory(env, '/ingest/check', {
    monitor_id: m.id, ts: now, ok: Boolean(ok),
    latency_ms: latency, error: error || ''
  }, ctx);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO service_checks_daily(monitor_id,day_ts,total,ok_count) VALUES(?,?,1,?)
      ON CONFLICT(monitor_id,day_ts) DO UPDATE SET total=total+1, ok_count=ok_count+excluded.ok_count`)
      .bind(m.id, Math.floor(now / 86400000) * 86400000, ok ? 1 : 0),
    env.DB.prepare('UPDATE service_monitors SET last_status=?,last_checked=?,last_latency=?,last_error=?,fail_count=? WHERE id=?')
      .bind(status, now, latency, error, failCount, m.id),
  ]);
  const vars = { name: m.name, url: m.url, error, latency, type: m.type || 'http' };
  if (status === 'down' && m.last_status !== 'down') {
    await env.DB.prepare('INSERT INTO service_incidents(monitor_id,started_at,error) VALUES(?,?,?)').bind(m.id, now, error).run();
    if (!maintenance && m.last_status !== 'unknown')
      await notify(env, renderMonitorMessage(template, { ...vars, status: 'down' }));
  } else if (status === 'up' && m.last_status === 'down') {
    await env.DB.prepare('UPDATE service_incidents SET ended_at=? WHERE monitor_id=? AND ended_at IS NULL').bind(now, m.id).run();
    if (!maintenance)
      await notify(env, renderMonitorMessage(template, { ...vars, status: 'up' }));
  }
  return status;
}

// Daily cert-expiry check for https monitors (crt.sh), warn at
// thresholds. Staggered by monitor id hash so checks spread over the day.
async function maybeCheckCert(env, m, now, template) {
  if ((m.type || 'http') !== 'http' || !String(m.url).startsWith('https://')) return;
  if (now - (m.cert_checked || 0) < 86400000) return;
  let host; try { host = new URL(m.url).hostname; } catch { return; }
  const expiry = await fetchCertExpiry(host).catch(() => null);
  await env.DB.prepare('UPDATE service_monitors SET cert_checked=?,cert_expiry=COALESCE(?,cert_expiry) WHERE id=?')
    .bind(now, expiry, m.id).run();
  if (!expiry) return;
  const daysLeft = Math.floor((expiry - now) / 86400000);
  const cfg = parseMonitorConfig(m.config);
  const threshold = certWarnThreshold(daysLeft, cfg.cert_warn_days || 14);
  if (threshold != null && String(m.cert_notified || '') !== `${expiry}:${threshold}`) {
    const msg = renderMonitorMessage(template, {
      name: m.name, url: m.url, type: 'http', status: 'cert', latency: '',
      error: `sertifikat TLS ${host} kedaluwarsa dalam ${daysLeft} hari (${new Date(expiry).toISOString().slice(0, 10)})`,
    });
    if (await notify(env, `⚠️ ${msg}`))
      await env.DB.prepare('UPDATE service_monitors SET cert_notified=? WHERE id=?')
        .bind(`${expiry}:${threshold}`, m.id).run();
  }
}

export async function runServiceChecks(env, ctx = null) {
  await ensureExtrasTables(env.DB);
  const now = Date.now();
  const { results } = await env.DB.prepare('SELECT * FROM service_monitors WHERE enabled=1').all();
  if (!results.length) return;
  const windows = await activeMaintenance(env.DB, now);
  const template = await monitorTemplate(env);
  for (const m of results) {
    const maint = inMaintenance(windows, m.id);
    if ((m.type || 'http') === 'push') {
      // Heartbeat overdue: no ping within interval (+30s grace).
      const overdue = m.last_checked && now - m.last_checked > (m.interval_min || 5) * 60000 + 30000;
      if (overdue && m.last_status !== 'down' && !maint)
        await recordMonitorResult(env, m, { ok: false, error: 'heartbeat terlambat', latency: 0 }, now, { maintenance: maint, template, ctx });
      continue;
    }
    if (maint) continue; // paused during maintenance, uptime untouched
    // Raw checks go home now, so the configured interval is back
    // (minimum 1 min, default 5).
    if (now - (m.last_checked || 0) < Math.max(1, m.interval_min || 5) * 60000 - 30000) continue;
    const result = await checkMonitor(m);
    await recordMonitorResult(env, m, result, now, { template, ctx });
    await maybeCheckCert(env, m, now, template).catch(e => console.warn('[monitors] cert', e.message));
  }
  // Retention: daily aggregates 90d (status bars). Legacy raw checks are
  // migration source for home: delete only after migration is verified
  // (HISTORY_RAW_PRUNE_ENABLED=true), never before.
  if (new Date(now).getUTCMinutes() < 5) {
    const cutoff = now - 30 * 86400000;
    const dayCutoff = Math.floor((now - 90 * 86400000) / 86400000) * 86400000;
    const { results: all } = await env.DB.prepare('SELECT id FROM service_monitors').all();
    if (all.length) {
      await env.DB.batch(all.flatMap(m => [
        ...(rawPruneEnabled(env)
          ? [env.DB.prepare('DELETE FROM service_checks WHERE monitor_id=? AND ts < ?').bind(m.id, cutoff)]
          : []),
        env.DB.prepare('DELETE FROM service_checks_daily WHERE monitor_id=? AND day_ts < ?').bind(m.id, dayCutoff),
      ]));
    }
  }
}

let monitorsCache = { at: 0, data: null };
async function monitorsWithUptime(db, { admin = false } = {}) {
  if (!admin && monitorsCache.data && Date.now() - monitorsCache.at < 600000) return monitorsCache.data;
  const now = Date.now();
  const { results } = await db.prepare('SELECT * FROM service_monitors ORDER BY group_name, name').all();
  const windows = await activeMaintenance(db, now);
  const since90 = Math.floor((now - 90 * 86400000) / 86400000) * 86400000, out = [];
  for (const m of results) {
    const { results: days } = await db.prepare(
      'SELECT day_ts,total,ok_count FROM service_checks_daily WHERE monitor_id=? AND day_ts>=? ORDER BY day_ts')
      .bind(m.id, since90).all();
    const sum = (fromDay) => days.filter(d => d.day_ts >= fromDay)
      .reduce((a, d) => ({ total: a.total + d.total, ok: a.ok + d.ok_count }), { total: 0, ok: 0 });
    const dayFloor = (daysAgo) => Math.floor((now - daysAgo * 86400000) / 86400000) * 86400000;
    // 24h from daily buckets (today+yesterday): was COUNT/SUM/AVG over
    // up to 1,440 raw rows per monitor on every cache refresh, and the
    // cache was invalidated by every check result, so it never held.
    const d24 = sum(dayFloor(1));
    const raw24 = { total: d24.total, ok: d24.ok, avg_latency: m.last_latency || null };
    const inc = await db.prepare('SELECT id,started_at,ended_at,error FROM service_incidents WHERE monitor_id=? ORDER BY started_at DESC LIMIT 5').bind(m.id).all();
    const cfg = parseMonitorConfig(m.config);
    const publicCfg = { ...cfg };
    if (!admin) { delete publicCfg.headers; delete publicCfg.body; }
    out.push({
      incidents: inc.results, id: m.id, name: m.name, url: m.url, type: m.type || 'http',
      keyword: m.keyword, interval_min: m.interval_min, enabled: m.enabled,
      retries: m.retries || 0, timeout_s: m.timeout_s || 15,
      tags: m.tags || '', group_name: m.group_name || '', config: publicCfg,
      status: inMaintenance(windows, m.id) ? 'maintenance' : m.last_status,
      last_checked: m.last_checked, latency: m.last_latency, error: m.last_error,
      cert_expiry: m.cert_expiry || null,
      ...(admin && m.type === 'push' ? { push_token: m.push_token || '' } : {}),
      uptime_24h: uptimePct(raw24.ok, raw24.total),
      avg_latency_24h: raw24.avg_latency == null ? null : Math.round(raw24.avg_latency),
      uptime_7d: uptimePct(sum(dayFloor(7)).ok, sum(dayFloor(7)).total),
      uptime_30d: uptimePct(sum(dayFloor(30)).ok, sum(dayFloor(30)).total),
      uptime_90d: uptimePct(sum(since90).ok, sum(since90).total),
      daily: days.map(d => ({ day_ts: d.day_ts, total: d.total, ok: d.ok_count })),
    });
  }
  if (!admin) monitorsCache = { at: Date.now(), data: out };
  return out;
}

export async function handleMonitorsAPI(request, env, sys) {
  await ensureExtrasTables(env.DB);
  if (request.method === 'GET') {
    const admin = await checkAuth(request, env, sys).catch(() => false);
    return json({ monitors: await monitorsWithUptime(env.DB, { admin }) });
  }
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  let d = {}; try { d = await request.json(); } catch { }
  monitorsCache = { at: 0, data: null };
  if (request.method === 'POST') {
    const v = validateMonitorInput(d);
    if (v.error) return json({ error: v.error }, 400);
    const id = crypto.randomUUID();
    const pushToken = v.value.type === 'push' ? crypto.randomUUID().replace(/-/g, '') : '';
    await env.DB.prepare(`INSERT INTO service_monitors(id,name,url,keyword,interval_min,enabled,type,config,tags,group_name,retries,timeout_s,push_token)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(id, v.value.name, v.value.url, v.value.keyword, v.value.interval_min, v.value.enabled,
        v.value.type, JSON.stringify(v.value.config), v.value.tags, v.value.group_name,
        v.value.retries, v.value.timeout_s, pushToken).run();
    return json({ ok: true, id, ...(pushToken ? { push_token: pushToken, push_url: `/api/monitors/push/${pushToken}` } : {}) });
  }
  if (request.method === 'PUT' && d.id) {
    const existing = await env.DB.prepare('SELECT * FROM service_monitors WHERE id=?').bind(d.id).first();
    if (!existing) return json({ error: 'monitor tidak ditemukan' }, 404);
    const v = validateMonitorInput(d, existing);
    if (v.error) return json({ error: v.error }, 400);
    const pushToken = v.value.type === 'push'
      ? (existing.push_token || crypto.randomUUID().replace(/-/g, '')) : (existing.push_token || '');
    await env.DB.prepare(`UPDATE service_monitors SET name=?,url=?,keyword=?,interval_min=?,enabled=?,type=?,config=?,tags=?,group_name=?,retries=?,timeout_s=?,push_token=? WHERE id=?`)
      .bind(v.value.name, v.value.url, v.value.keyword, v.value.interval_min, v.value.enabled,
        v.value.type, JSON.stringify(v.value.config), v.value.tags, v.value.group_name,
        v.value.retries, v.value.timeout_s, pushToken, d.id).run();
    return json({ ok: true, ...(v.value.type === 'push' ? { push_token: pushToken, push_url: `/api/monitors/push/${pushToken}` } : {}) });
  }
  if (request.method === 'DELETE' && d.id) {
    await env.DB.batch([env.DB.prepare('DELETE FROM service_monitors WHERE id=?').bind(d.id),
      env.DB.prepare('DELETE FROM service_checks WHERE monitor_id=?').bind(d.id),
      env.DB.prepare('DELETE FROM service_checks_daily WHERE monitor_id=?').bind(d.id),
      env.DB.prepare('DELETE FROM service_incidents WHERE monitor_id=?').bind(d.id)]);
    return json({ ok: true });
  }
  return json({ error: 'method' }, 405);
}

// Push/heartbeat: GET|POST /api/monitors/push/<token>?status=up|down&msg=&ping=
export async function handleMonitorPush(request, env, token, ctx = null) {
  await ensureExtrasTables(env.DB);
  if (!/^[a-f0-9]{16,64}$/i.test(token || '')) return json({ error: 'token tidak valid' }, 400);
  const m = await env.DB.prepare("SELECT * FROM service_monitors WHERE push_token=? AND type='push'").bind(token).first();
  if (!m) return json({ error: 'monitor tidak ditemukan' }, 404);
  const url = new URL(request.url);
  let status = url.searchParams.get('status') || 'up';
  let msg = url.searchParams.get('msg') || '';
  let ping = Number(url.searchParams.get('ping')) || 0;
  if (request.method === 'POST') {
    const body = await request.json().catch(() => null);
    if (body) { status = body.status || status; msg = body.msg || msg; ping = Number(body.ping) || ping; }
  }
  const ok = status !== 'down';
  const now = Date.now();
  const windows = await activeMaintenance(env.DB, now);
  await recordMonitorResult(env, m,
    { ok, error: ok ? '' : String(msg || 'heartbeat down').slice(0, 200), latency: Math.max(0, Math.round(ping)) },
    now, { maintenance: inMaintenance(windows, m.id), template: await monitorTemplate(env), ctx });
  return json({ ok: true });
}

// Maintenance windows CRUD: GET public, write admin.
export async function handleMaintenanceAPI(request, env, sys) {
  await ensureExtrasTables(env.DB);
  if (request.method === 'GET') {
    const { results } = await env.DB.prepare(
      'SELECT * FROM maintenance_windows WHERE ends_at>=? ORDER BY starts_at LIMIT 50').bind(Date.now() - 86400000).all();
    return json({ maintenance: results });
  }
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  let d = {}; try { d = await request.json(); } catch { }
  monitorsCache = { at: 0, data: null };
  if (request.method === 'POST') {
    const starts = Number(d.starts_at), ends = Number(d.ends_at);
    if (!d.title || !starts || !ends || ends <= starts) return json({ error: 'title/starts_at/ends_at wajib, ends>starts' }, 400);
    const id = crypto.randomUUID();
    await env.DB.prepare('INSERT INTO maintenance_windows(id,title,starts_at,ends_at,monitor_ids,created_at) VALUES(?,?,?,?,?,?)')
      .bind(id, String(d.title).slice(0, 120), starts, ends,
        Array.isArray(d.monitor_ids) ? d.monitor_ids.join(',').slice(0, 2000) : String(d.monitor_ids || '').slice(0, 2000),
        Date.now()).run();
    return json({ ok: true, id });
  }
  if (request.method === 'DELETE' && d.id) {
    await env.DB.prepare('DELETE FROM maintenance_windows WHERE id=?').bind(d.id).run();
    return json({ ok: true });
  }
  return json({ error: 'method' }, 405);
}

// Status announcements CRUD: GET public (active), write admin.
export async function handleAnnouncementsAPI(request, env, sys) {
  await ensureExtrasTables(env.DB);
  if (request.method === 'GET') {
    const now = Date.now();
    const { results } = await env.DB.prepare(
      `SELECT * FROM status_announcements WHERE (starts_at=0 OR starts_at<=?) AND (ends_at=0 OR ends_at>=?)
       ORDER BY created_at DESC LIMIT 20`).bind(now, now).all();
    return json({ announcements: results });
  }
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  let d = {}; try { d = await request.json(); } catch { }
  if (request.method === 'POST') {
    if (!d.title) return json({ error: 'title wajib' }, 400);
    const level = ['info', 'warning', 'incident', 'maintenance'].includes(d.level) ? d.level : 'info';
    const id = crypto.randomUUID();
    await env.DB.prepare('INSERT INTO status_announcements(id,title,body,level,starts_at,ends_at,created_at) VALUES(?,?,?,?,?,?,?)')
      .bind(id, String(d.title).slice(0, 160), String(d.body || '').slice(0, 2000), level,
        Number(d.starts_at) || 0, Number(d.ends_at) || 0, Date.now()).run();
    return json({ ok: true, id });
  }
  if (request.method === 'DELETE' && d.id) {
    await env.DB.prepare('DELETE FROM status_announcements WHERE id=?').bind(d.id).run();
    return json({ ok: true });
  }
  return json({ error: 'method' }, 405);
}

const STATUS_SETTING_KEYS = ['status_title', 'status_description', 'status_accent', 'status_logo_url', 'monitor_msg_template'];
export async function handleStatusSettingsAPI(request, env, sys) {
  await ensureExtrasTables(env.DB);
  const s = await loadSettings(env.DB).catch(() => ({}));
  if (request.method === 'GET')
    return json({ settings: Object.fromEntries(STATUS_SETTING_KEYS.map(k => [k, s[k] || ''])) });
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  let d = {}; try { d = await request.json(); } catch { }
  const src = d.settings && typeof d.settings === 'object' ? d.settings : d;
  for (const k of STATUS_SETTING_KEYS) {
    if (src[k] === undefined) continue;
    let v = String(src[k]).slice(0, k === 'monitor_msg_template' ? 500 : 300);
    if (k === 'status_accent' && v && !/^#[0-9a-f]{6}$/i.test(v)) return json({ error: 'status_accent harus #rrggbb' }, 400);
    if (k === 'status_logo_url' && v && !/^https:\/\//.test(v)) return json({ error: 'status_logo_url harus https' }, 400);
    await env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(k, v).run();
  }
  return json({ ok: true });
}

// GET /api/container-history?server_id=&hours= (read auth like /api/extras)
// -> {points:[{ts,name,cpu_pct,mem_mb,net_rx,net_tx,status_up}]}, max 5000.
// Bucket-downsampled in SQL over idx_container_history_server_ts; bucket
// width grows with the window so per-container points stay bounded.
export const CONTAINER_HISTORY_HOURS = [1, 6, 12, 24, 168, 720, 2160];
// D1 budget: history scans are hundreds of rows; cache per isolate so
// polling cannot multiply them (points now land every 2h/15min anyway).
const historyResponseCache = new Map();
function historyCacheGet(key) {
  const hit = historyResponseCache.get(key);
  return hit && Date.now() - hit.at < 300000 ? hit.data : null;
}
function historyCacheSet(key, data) {
  if (historyResponseCache.size > 64) historyResponseCache.clear();
  historyResponseCache.set(key, { at: Date.now(), data });
  return data;
}
const CONTAINER_BUCKET_MS = { 1: 300000, 6: 300000, 12: 300000, 24: 300000, 168: 3600000, 720: 21600000, 2160: 43200000 };
export async function handleContainerHistory(request, env, sys) {
  await ensureExtrasTables(env.DB);
  if (!await canReadExtras(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  const url = new URL(request.url);
  const serverId = url.searchParams.get('server_id') || '';
  if (!serverId) return json({ error: 'server_id wajib' }, 400);
  const hours = Number(url.searchParams.get('hours') ?? 24);
  if (!CONTAINER_HISTORY_HOURS.includes(hours))
    return json({ error: `hours harus salah satu: ${CONTAINER_HISTORY_HOURS.join(', ')}` }, 400);
  const cacheKey = `container:${serverId}:${hours}`;
  const cached = historyCacheGet(cacheKey);
  if (cached) return json(cached, 200, { 'X-History-Source': cached.source || 'd1-fallback' });
  if (historyConfigured(env)) {
    try {
      const data = await fetchHistory(env, '/history/containers' + historyQuery({ server_id: serverId, hours }));
      if (!Array.isArray(data?.points)) throw new Error('history home: points missing');
      const payload = historyCacheSet(cacheKey, { server_id: serverId, hours, points: data.points, source: 'home' });
      return json(payload, 200, { 'X-History-Source': 'home' });
    } catch (e) { console.warn('[container-history] home failed, D1 fallback', e?.message || e); }
  }
  const bucket = CONTAINER_BUCKET_MS[hours];
  const since = Date.now() - hours * 3600000;
  const { results } = await env.DB.prepare(
    `SELECT CAST(ts / ? AS INTEGER) * ? AS ts, name,
       AVG(cpu_pct) AS cpu_pct, AVG(mem_mb) AS mem_mb,
       MAX(net_rx) AS net_rx, MAX(net_tx) AS net_tx,
       CAST(ROUND(AVG(status_up)) AS INTEGER) AS status_up
     FROM container_history
     WHERE server_id=? AND ts>=?
     GROUP BY name, CAST(ts / ? AS INTEGER)
     ORDER BY ts ASC, name ASC
     LIMIT 5000`).bind(bucket, bucket, serverId, since, bucket).all();
  const payload = historyCacheSet(cacheKey, { server_id: serverId, hours, points: results, source: 'd1-fallback' });
  return json(payload, 200, { 'X-History-Source': 'd1-fallback' });
}

// GET /api/monitors/history?id=&hours= (public, like GET /api/monitors)
// -> {points:[{ts,ok,latency_ms}]}, max 2000, bucket-downsampled over
// idx_service_checks (monitor_id, ts). ok = majority in bucket.
export async function handleMonitorHistory(request, env, sys) {
  await ensureExtrasTables(env.DB);
  const url = new URL(request.url);
  const id = url.searchParams.get('id') || '';
  if (!id) return json({ error: 'id wajib' }, 400);
  const hours = Number(url.searchParams.get('hours') ?? 24);
  if (!CONTAINER_HISTORY_HOURS.includes(hours))
    return json({ error: `hours harus salah satu: ${CONTAINER_HISTORY_HOURS.join(', ')}` }, 400);
  const cacheKey = `monitor:${id}:${hours}`;
  const cached = historyCacheGet(cacheKey);
  if (cached) return json(cached, 200, { 'X-History-Source': cached.source || 'd1-fallback' });
  const monitor = await env.DB.prepare('SELECT id,name FROM service_monitors WHERE id=?').bind(id).first();
  if (!monitor) return json({ error: 'monitor tidak ditemukan' }, 404);
  if (historyConfigured(env)) {
    try {
      const data = await fetchHistory(env, '/history/checks' + historyQuery({ monitor_id: id, hours }));
      if (!Array.isArray(data?.points)) throw new Error('history home: points missing');
      const payload = historyCacheSet(cacheKey, { id, name: monitor.name, hours, points: data.points, source: 'home' });
      return json(payload, 200, { 'X-History-Source': 'home' });
    } catch (e) { console.warn('[monitor-history] home failed, D1 fallback', e?.message || e); }
  }
  // Smallest 5-min-multiple bucket keeping raw-cadence points <=2000.
  const bucket = Math.max(300000, Math.ceil(hours * 3600000 / 2000 / 300000) * 300000);
  const since = Date.now() - hours * 3600000;
  const { results } = await env.DB.prepare(
    `SELECT CAST(ts / ? AS INTEGER) * ? AS ts,
       CAST(ROUND(AVG(ok)) AS INTEGER) AS ok,
       AVG(latency) AS latency_ms
     FROM service_checks
     WHERE monitor_id=? AND ts>=?
     GROUP BY CAST(ts / ? AS INTEGER)
     ORDER BY ts ASC
     LIMIT 2000`).bind(bucket, bucket, id, since, bucket).all();
  const payload = historyCacheSet(cacheKey, { id, name: monitor.name, hours, points: results, source: 'd1-fallback' });
  return json(payload, 200, { 'X-History-Source': 'd1-fallback' });
}

// GET/PUT /api/user-settings (admin; keyed by JWT sub) -> {settings}
// PUT accepts {settings:{...}} or a bare settings object; replaces whole.
export async function handleUserSettings(request, env, sys) {
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  await ensureExtrasTables(env.DB);
  const user = await getAuthenticatedUser(request, env, sys);
  const userId = String(user?.sub || 'admin').slice(0, 128);
  if (request.method === 'GET') {
    const row = await env.DB.prepare('SELECT settings,updated_at FROM user_settings WHERE user_id=?')
      .bind(userId).first();
    let settings = {};
    try { settings = JSON.parse(row?.settings || '{}'); } catch { settings = {}; }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) settings = {};
    return json({ ok: true, settings, updated_at: row?.updated_at ?? null });
  }
  if (request.method === 'PUT') {
    let d; try { d = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
    // {settings:{...}} wrapper, or bare object. A present-but-non-object
    // `settings` key is an error, not a bare settings object.
    if (d && typeof d === 'object' && !Array.isArray(d) && 'settings' in d
      && (!d.settings || typeof d.settings !== 'object' || Array.isArray(d.settings)))
      return json({ error: 'settings harus objek JSON' }, 400);
    const settings = (d && typeof d === 'object' && !Array.isArray(d) && d.settings)
      ? d.settings : d;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings))
      return json({ error: 'settings harus objek JSON' }, 400);
    const serialized = JSON.stringify(settings);
    if (serialized.length > 65536) return json({ error: 'settings terlalu besar (maks 64KB)' }, 413);
    const now = Date.now();
    await env.DB.prepare(
      'INSERT INTO user_settings(user_id,settings,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET settings=excluded.settings,updated_at=excluded.updated_at')
      .bind(userId, serialized, now).run();
    return json({ ok: true, settings, updated_at: now });
  }
  return json({ error: 'method' }, 405);
}

// Hourly retention sweep (cron '0 * * * *'): bounded, indexed deletes.
// Each DELETE removes at most RETENTION_BATCH rows via an age index;
// loops a capped number of rounds so a backlog drains over hours
// without one unbounded write.
const RETENTION_BATCH = 5000;
const RETENTION_MAX_ROUNDS = 20;
export async function runExtrasRetention(env, now = Date.now()) {
  await ensureExtrasTables(env.DB);
  const deleted = {};
  // docker_commands keeps its requested_at index (writes are rare).
  try {
    let total = 0;
    for (let round = 0; round < RETENTION_MAX_ROUNDS; round++) {
      const res = await env.DB.prepare(
        `DELETE FROM docker_commands WHERE rowid IN (SELECT rowid FROM docker_commands WHERE requested_at < ? LIMIT ?)`)
        .bind(now - 180 * 86400000, RETENTION_BATCH).run();
      const changes = res?.meta?.changes || 0;
      total += changes;
      if (changes < RETENTION_BATCH) break;
    }
    deleted.docker_commands = total;
  } catch (e) { console.warn('[extras] retention', 'docker_commands', e.message); }
  // History tables: per-server deletes served by (server_id, ts) indexes,
  // so no ts-only index tax on every insert (D1 budget).
  // Legacy raw history is migration source for home: no deletes until
  // migration is verified (HISTORY_RAW_PRUNE_ENABLED=true).
  const jobs = rawPruneEnabled(env) ? [
    ['smart_history', now - 365 * 86400000],
    ['container_history', now - 30 * 86400000],
    ['power_history', now - 90 * 86400000],
  ] : [];
  let serverIds = [];
  try {
    const { results } = await env.DB.prepare(
      'SELECT server_id FROM server_extras UNION SELECT server_id FROM power_latest').all();
    serverIds = results.map(r => r.server_id);
  } catch { /* no servers yet */ }
  for (const [table, cutoff] of jobs) {
    let total = 0;
    try {
      for (const sid of serverIds) {
        for (let round = 0; round < RETENTION_MAX_ROUNDS; round++) {
          const res = await env.DB.prepare(
            `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE server_id=? AND ts < ? LIMIT ?)`)
            .bind(sid, cutoff, RETENTION_BATCH).run();
          const changes = res?.meta?.changes || 0;
          total += changes;
          if (changes < RETENTION_BATCH) break;
        }
      }
    } catch (e) { console.warn('[extras] retention', table, e.message); }
    deleted[table] = total;
  }
  return deleted;
}

// Phase 3 config + test (admin only)
export async function handleWaConfig(request, env, sys) {
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  await ensureExtrasTables(env.DB);
  let d = {}; try { d = await request.json(); } catch { }
  if (d.url !== undefined) {
    for (const [k, v] of [['wa_webhook_url', String(d.url || '')], ['wa_webhook_secret', String(d.secret || '')]])
      await env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(k, v).run();
  }
  if (d.test) await notify(env, '🔔 Tes alert WhatsApp dari CF-Server-Monitor (monitor.mahdiwafy.my.id)');
  const s = await loadSettings(env.DB);
  return json({ ok: true, configured: !!(s.wa_webhook_url && s.wa_webhook_secret) });
}

// Offline-alert configuration status + test send (admin only). Responses
// expose channel type/effective threshold only, never tokens or URLs.
export async function handleAlertsStatus(request, env, sys) {
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  const settings = await loadSiteSettings(env.DB, { forceRefresh: true });
  return json({ ok: true, ...getAlertChannelStatus(settings) });
}

export async function handleAlertsTest(request, env, sys) {
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  const settings = await loadSiteSettings(env.DB, { forceRefresh: true });
  const status = getAlertChannelStatus(settings);
  if (!status.channel_configured)
    return json({ ok: false, sent: false, ...status, error: 'channel alert belum terkonfigurasi' }, 409);
  const msg = '🔔 Tes alert CF-Server-Monitor — channel notifikasi berfungsi.';
  const err = await sendNotification(settings, msg, {
    event: 'test', emoji: '🔔', clients: ['CF Server Monitor'], count: 1, message: msg,
  }, env.DB, env);
  if (err) {
    // sendNotification errors can embed the channel URL/token; redact both.
    let safe = String(err);
    for (const secret of [settings.tg_bot_token, settings.notification_webhook_url])
      if (secret) safe = safe.split(String(secret)).join('[redacted]');
    return json({ ok: false, sent: false, ...status, error: safe.slice(0, 300) }, 502);
  }
  return json({ ok: true, sent: true, ...status });
}

const page = (title, body) => new Response(`<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>@import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap');*{box-sizing:border-box}body{font-family:Inter,system-ui,sans-serif;background:#161718;color:#f7f7f8;margin:0;padding:16px;font-size:14px}main{max-width:1600px;margin:0 auto}nav{height:64px;background:#191a1c;border:1px solid #2a2b2d99;border-radius:10.8px;display:flex;align-items:center;padding:0 24px;font-size:20px;font-weight:700;letter-spacing:-.04em;margin-bottom:16px}h1{font-size:24px;font-weight:600;letter-spacing:-.025em;margin:0 0 16px}h2{font-size:18px}h3{font-size:14px;color:#a7aaae}.card{background:#191a1c;border:1px solid #2a2b2d99;border-radius:12.8px;padding:16px 20px;margin:0 0 12px;overflow-wrap:anywhere}.up{color:#3db866}.down{color:#ef4444}.unknown{color:#eab308}small{color:#a7aaae}table{width:100%;border-collapse:collapse}td,th{padding:8px 6px;text-align:left;font-size:14px;border-bottom:1px solid #2a2b2d80}@media(prefers-color-scheme:light){body{background:#fafaf9;color:#1a1a1a}nav,.card{background:#fff;border-color:#dddad799}small,h3{color:#5c5957}td,th{border-color:#dddad780}}</style></head><body><main><nav>beszel</nav>${body}</main></body></html>`,
  { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=60' } });

let statusPageCache = { at: 0, html: null };
export async function handleStatusPage(env) {
  // D1 budget: public page; serve the rendered HTML from isolate cache
  // for 5 min so public polling/bots cannot multiply D1 reads.
  if (statusPageCache.html && Date.now() - statusPageCache.at < 300000) {
    return new Response(statusPageCache.html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
  }
  await ensureExtrasTables(env.DB);
  const [mons, settings, windows, ann] = await Promise.all([
    monitorsWithUptime(env.DB),
    loadSettings(env.DB).catch(() => ({})),
    activeMaintenance(env.DB),
    env.DB.prepare(`SELECT * FROM status_announcements
      WHERE (starts_at=0 OR starts_at<=?) AND (ends_at=0 OR ends_at>=?)
      ORDER BY created_at DESC LIMIT 20`).bind(Date.now(), Date.now()).all().catch(() => ({ results: [] })),
  ]);
  const title = settings.status_title || 'Status Layanan';
  const accent = /^#[0-9a-f]{6}$/i.test(settings.status_accent || '') ? settings.status_accent : '#0b57d0';
  const logo = /^https:\/\//.test(settings.status_logo_url || '')
    ? `<img src="${esc(settings.status_logo_url)}" alt="" style="height:36px;border-radius:10px">` : '';
  const down = mons.filter(m => m.status === 'down').length;
  const maint = mons.filter(m => m.status === 'maintenance').length;
  const overall = down ? '🔴 Ada layanan bermasalah' : maint ? '🛠️ Maintenance berlangsung' : '🟢 Semua layanan beroperasi';
  const bar = (m) => {
    const byDay = new Map(m.daily.map(d => [d.day_ts, d]));
    const today = Math.floor(Date.now() / 86400000) * 86400000;
    let cells = '';
    for (let i = 89; i >= 0; i--) {
      const day = today - i * 86400000, d = byDay.get(day);
      const pct = d && d.total ? d.ok / d.total : null;
      const cls = pct == null ? 'none' : pct >= 0.999 ? 'ok' : pct >= 0.95 ? 'warn' : 'bad';
      const label = `${new Date(day).toISOString().slice(0, 10)}: ${pct == null ? 'tidak ada data' : (Math.round(pct * 10000) / 100) + '% uptime'}`;
      cells += `<span class="cell ${cls}" title="${esc(label)}"></span>`;
    }
    return `<div class="bar">${cells}</div><div class="barlbl"><span>90 hari lalu</span><span>${m.uptime_90d ?? '-'}% uptime</span><span>hari ini</span></div>`;
  };
  const groups = new Map();
  for (const m of mons) {
    const g = m.group_name || 'Layanan';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(m);
  }
  const certNote = (m) => {
    if (!m.cert_expiry) return '';
    const days = Math.floor((m.cert_expiry - Date.now()) / 86400000);
    return ` · sertifikat ${days} hari lagi`;
  };
  const groupHtml = [...groups.entries()].map(([g, list]) => `
    <h2>${esc(g)}</h2>${list.map(m => `<div class="card">
      <div class="row"><b class="${esc(m.status)}">●</b> <b>${esc(m.name)}</b>
      <span class="chip">${esc(m.type)}</span>${(m.tags || '').split(',').filter(Boolean).map(t => `<span class="chip">${esc(t)}</span>`).join('')}
      <span class="sp"></span><b class="${esc(m.status)}">${esc(m.status)}</b></div>
      <small>${esc(m.url)} · latency ${m.latency || '-'}ms (rata-rata 24j ${m.avg_latency_24h ?? '-'}ms)${certNote(m)}</small><br>
      <small>Uptime 24j ${m.uptime_24h ?? '-'}% · 7 hari ${m.uptime_7d ?? '-'}% · 30 hari ${m.uptime_30d ?? '-'}%${m.error && m.status === 'down' ? ' · ' + esc(m.error) : ''}</small>
      ${bar(m)}</div>`).join('')}`).join('');
  const annHtml = ann.results.map(a => `<div class="card ann ${esc(a.level)}"><b>${esc(a.title)}</b>${a.body ? `<br><small>${esc(a.body)}</small>` : ''}</div>`).join('');
  const maintHtml = windows.map(w => `<div class="card ann maintenance"><b>🛠️ ${esc(w.title)}</b><br><small>${new Date(w.starts_at).toISOString()} – ${new Date(w.ends_at).toISOString()}</small></div>`).join('');
  const body = `<div class="hero" style="background:linear-gradient(135deg,${accent}33,transparent)">${logo}
    <h1>${esc(title)}</h1>${settings.status_description ? `<p>${esc(settings.status_description)}</p>` : ''}
    <p class="overall">${overall}</p></div>${annHtml}${maintHtml}${groupHtml}
    <small>Diperbarui otomatis tiap beberapa menit · CF Monitor</small>`;
  const html = `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>
*{box-sizing:border-box}body{font-family:Inter,system-ui,sans-serif;background:#10131a;color:#eef1f6;margin:0;padding:16px;font-size:14px}
main{max-width:900px;margin:0 auto}.hero{border-radius:28px;padding:28px;margin-bottom:16px}
h1{font-size:32px;font-weight:800;letter-spacing:-.03em;margin:8px 0}h2{font-size:18px;margin:24px 4px 10px}
.overall{font-size:17px;font-weight:700}.card{background:#1a1f2a;border-radius:24px;padding:16px 20px;margin:0 0 12px;overflow-wrap:anywhere}
.ann{border-left:6px solid ${accent}}.ann.incident{border-left-color:#ef4444}.ann.warning,.ann.maintenance{border-left-color:#eab308}
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.sp{flex:1}.chip{background:#ffffff1c;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:600}
.up{color:#3db866}.down{color:#ef4444}.unknown,.maintenance{color:#eab308}small{color:#a7b0c0}
.bar{display:flex;gap:2px;margin-top:12px}.cell{flex:1;height:28px;border-radius:3px;background:#ffffff14;min-width:0}
.cell.ok{background:#3db866}.cell.warn{background:#eab308}.cell.bad{background:#ef4444}
.barlbl{display:flex;justify-content:space-between;color:#a7b0c0;font-size:12px;margin-top:4px}
@media(prefers-color-scheme:light){body{background:#f4f6fb;color:#141a26}.card{background:#fff}small,.barlbl{color:#5b6577}.chip{background:#00000010}.cell{background:#00000012}}
</style></head><body><main>${body}</main></body></html>`;
  statusPageCache = { at: Date.now(), html };
  return new Response(html,
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
}

export async function handleExtrasPage(env) {
  await ensureExtrasTables(env.DB);
  const { results } = await env.DB.prepare('SELECT e.data,e.updated_at,s.name FROM server_extras e LEFT JOIN servers s ON s.id=e.server_id').all();
  if (!results.length) return page('Detail Server', '<h1>Detail Server</h1><div class="card">Belum ada data sidecar (SMART/systemd/Docker). Pasang collector di server.</div>');
  const body = results.map(r => {
    const d = JSON.parse(r.data || '{}');
    const smart = (d.smart || []).map(x => `<tr><td>${esc(x.device)}</td><td class="${x.healthy ? 'up' : 'down'}">${x.healthy ? 'Sehat' : 'GAGAL'}</td><td>${x.temp_c ?? '-'}°C</td><td>realloc ${x.reallocated ?? '-'} · pending ${x.pending ?? '-'}</td><td>${x.power_on_hours ?? '-'} jam</td></tr>`).join('');
    const cont = (d.containers || []).map(c => `<tr><td>${esc(c.name)}</td><td>${esc(c.status)}</td><td>${esc(c.health || '-')}</td><td>${c.cpu_pct ?? '-'}%</td><td>${esc(c.mem || '-')}</td></tr>`).join('');
    return `<div class="card"><h2>${esc(r.name || d.hostname || 'Server')}</h2><small>Update ${new Date(r.updated_at).toISOString()}</small>
    <h3>SMART Disk</h3><table>${smart || '<tr><td>Tidak ada data</td></tr>'}</table>
    <h3>systemd Failed</h3><p>${(d.systemd_failed || []).length ? esc(d.systemd_failed.join(', ')) : 'Tidak ada'}</p>
    <h3>Docker Container</h3><table>${cont || '<tr><td>Tidak ada data</td></tr>'}</table></div>`;
  }).join('');
  return page('Detail Server', `<h1>Detail Server (SMART · systemd · Docker)</h1>${body}`);
}

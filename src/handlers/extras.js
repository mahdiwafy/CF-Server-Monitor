// Wafy fork extras: SMART/systemd/Docker sidecar data, HTTP service monitors,
// public status page, WhatsApp alert channel. Additive D1 tables only.
import { sendNotification, getAlertChannelStatus } from '../services/notification.js';
import { loadSettings, loadSiteSettings } from '../utils/settings.js';
import { checkAuth, getAuthenticatedToken } from '../middleware/auth.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let extrasTablesReady = null;
export function ensureExtrasTables(db) {
  // Memoized per isolate: previously 6 DDL statements ran every cron minute
  // and on every extras/status request.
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
  ]); await backfillServiceChecksDaily(db); await seedMonitors(db); })().catch(err => { extrasTablesReady = null; throw err; });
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

// Returns true when delivered (or no channel configured: nothing to retry).
async function notify(env, msg) {
  const settings = await loadSettings(env.DB);
  let delivered = false;
  try {
    const err = await sendNotification(settings, msg, {});
    if (err) console.warn('[extras] notify failed'); else delivered = true;
  } catch (e) { console.warn('[extras] notify', e.message); }
  // WhatsApp channel (phase 3): only if already configured in settings;
  // never enabled implicitly here.
  const waUrl = settings.wa_webhook_url, waSecret = settings.wa_webhook_secret;
  if (waUrl && waSecret) {
    try {
      const res = await fetch(waUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WA-Secret': waSecret }, body: JSON.stringify({ text: msg }) });
      if (res.ok) delivered = true;
    } catch (e) { console.warn('[extras] wa notify', e.message); }
  }
  return delivered;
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

// Phase 1: sidecar POST /api/extras/report {id, secret, smart:[], systemd_failed:[], containers:[]}
export async function handleExtrasReport(request, env) {
  await ensureExtrasTables(env.DB);
  let data; try { data = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
  if (!data.id || data.secret !== env.API_SECRET) return json({ error: 'unauthorized' }, 401);
  const arr = (v, n) => Array.isArray(v) ? v.slice(0, n) : [];
  const clean = {
    // Strip serial numbers defensively; cap the attribute table per disk.
    smart: arr(data.smart, 32).filter(d => d && typeof d === 'object' && (d.model || d.temp_c != null || d.power_on_hours != null))
      .map(d => { const { serial_number, serial, ...rest } = d; if (Array.isArray(rest.attributes)) rest.attributes = rest.attributes.slice(0, 64); return rest; }),
    systemd_failed: arr(data.systemd_failed, 64),
    containers: arr(data.containers, 128),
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
  await env.DB.prepare('INSERT INTO server_extras(server_id,data,updated_at) VALUES(?,?,?) ON CONFLICT(server_id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at')
    .bind(String(data.id), JSON.stringify(clean), now).run();
  await recordSmartHistory(env.DB, String(data.id), clean.smart, now);
  const srv = await env.DB.prepare('SELECT name FROM servers WHERE id=?').bind(String(data.id)).first().catch(() => null);
  const name = srv?.name || clean.hostname || data.id;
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

// SMART history: at most one point per disk per hour.
async function recordSmartHistory(db, serverId, smart, now) {
  const num = v => (v == null || Number.isNaN(Number(v))) ? null : Number(v);
  try {
    for (const d of smart) {
      const device = String(d.device || '').slice(0, 64);
      if (!device) continue;
      const last = await db.prepare('SELECT MAX(ts) ts FROM smart_history WHERE server_id=? AND device=?').bind(serverId, device).first();
      if (last?.ts && now - last.ts < 3600000) continue;
      await db.prepare('INSERT INTO smart_history(server_id,device,ts,temp_c,wear_pct,power_on_hours) VALUES(?,?,?,?,?,?)')
        .bind(serverId, device, now, num(d.temp_c), num(d.wear_pct), num(d.power_on_hours)).run();
    }
  } catch (e) { console.warn('[extras] smart_history', e.message); }
}

export async function handleExtrasList(request, env, sys) {
  await ensureExtrasTables(env.DB);
  if (sys?.is_public !== 'true' && !await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  const { results } = await env.DB.prepare('SELECT e.server_id,e.data,e.updated_at,s.name FROM server_extras e LEFT JOIN servers s ON s.id=e.server_id').all();
  // Latest 96 points per device (~4 days hourly), oldest first for charting.
  const history = {};
  if (results.length) {
    try {
      const ids = results.map(r => r.server_id);
      // Bound the scan: smart_history is never pruned, so an unbounded
      // window query reads every point ever recorded on each dashboard
      // load. 96 hourly points span 4 days; 14 days leaves gap headroom
      // and uses idx_smart_history_server_ts (server_id, ts).
      const since = Date.now() - 14 * 86400000;
      const { results: points } = await env.DB.prepare(
        `SELECT server_id,device,ts,temp_c,wear_pct,power_on_hours FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY server_id,device ORDER BY ts DESC) rn
           FROM smart_history WHERE server_id IN (${ids.map(() => '?').join(',')}) AND ts >= ?
         ) WHERE rn<=96 ORDER BY server_id,device,ts ASC`).bind(...ids, since).all();
      for (const p of points) {
        ((history[p.server_id] ??= {})[p.device] ??= []).push(
          { ts: p.ts, temp_c: p.temp_c, wear_pct: p.wear_pct, power_on_hours: p.power_on_hours });
      }
    } catch (e) { console.warn('[extras] smart_history list', e.message); }
  }
  return json({ servers: results.map(r => ({ id: r.server_id, name: r.name || r.server_id, updated_at: r.updated_at, ...JSON.parse(r.data || '{}'), smart_history: history[r.server_id] || {} })) });
}

// Docker control: admin queues a command, the on-server agent polls/claims it
// and posts the result back. docker_commands doubles as the audit log.
const DOCKER_ACTIONS = new Set(['start', 'stop', 'restart']);
const COMMAND_TTL_MS = 5 * 60000;      // pending commands expire after 5 min
const EXTRAS_FRESH_MS = 15 * 60000;    // collector data must be <15 min old

async function expireStaleCommands(db, serverId, now) {
  await db.prepare("UPDATE docker_commands SET status='expired',finished_at=? WHERE server_id=? AND status='pending' AND requested_at<?")
    .bind(now, serverId, now - COMMAND_TTL_MS).run();
}

async function requestedBy(request, env, sys) {
  try {
    const token = await getAuthenticatedToken(request, env, sys);
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (payload?.sub) return String(payload.sub).slice(0, 64);
  } catch { /* fall through */ }
  return 'admin';
}

// POST /api/extras/docker/command {server_id, container, action} (admin)
export async function handleDockerCommand(request, env, sys) {
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  await ensureExtrasTables(env.DB);
  let d; try { d = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
  const serverId = String(d.server_id || ''), container = String(d.container || ''), action = String(d.action || '');
  if (!serverId || !container) return json({ error: 'server_id/container wajib' }, 400);
  if (!DOCKER_ACTIONS.has(action)) return json({ error: 'action harus start/stop/restart' }, 400);
  const now = Date.now();
  await expireStaleCommands(env.DB, serverId, now);
  const extras = await env.DB.prepare('SELECT data,updated_at FROM server_extras WHERE server_id=?').bind(serverId).first();
  if (!extras || now - (extras.updated_at || 0) > EXTRAS_FRESH_MS)
    return json({ error: 'collector tidak aktif di server ini (data extras basi/tidak ada)', code: 'collector_inactive' }, 409);
  let containers = [];
  try { containers = JSON.parse(extras.data || '{}').containers || []; } catch { /* treated as empty */ }
  if (!containers.some(c => c && c.name === container))
    return json({ error: `container ${container} tidak ada di server ini` }, 404);
  const active = await env.DB.prepare("SELECT id FROM docker_commands WHERE server_id=? AND container=? AND status IN ('pending','running') LIMIT 1")
    .bind(serverId, container).first();
  if (active) return json({ error: 'sudah ada perintah berjalan untuk container ini', code: 'command_in_progress', id: active.id }, 409);
  const command = { id: crypto.randomUUID(), server_id: serverId, container, action, status: 'pending',
    requested_at: now, claimed_at: null, finished_at: null, result: null, requested_by: await requestedBy(request, env, sys) };
  await env.DB.prepare('INSERT INTO docker_commands(id,server_id,container,action,status,requested_at,requested_by) VALUES(?,?,?,?,?,?,?)')
    .bind(command.id, serverId, container, action, 'pending', now, command.requested_by).run();
  return json({ ok: true, id: command.id, command }, 201);
}

// GET /api/extras/docker/commands?server_id=... (admin): last 20, newest first
export async function handleDockerCommandsList(request, env, sys) {
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  await ensureExtrasTables(env.DB);
  const serverId = new URL(request.url).searchParams.get('server_id') || '';
  if (!serverId) return json({ error: 'server_id wajib' }, 400);
  await expireStaleCommands(env.DB, serverId, Date.now());
  const { results } = await env.DB.prepare('SELECT id,server_id,container,action,status,requested_at,claimed_at,finished_at,result,requested_by FROM docker_commands WHERE server_id=? ORDER BY requested_at DESC LIMIT 20')
    .bind(serverId).all();
  return json({ commands: results });
}

function agentAuthorized(d, env) {
  return Boolean(env.API_SECRET) && d && d.id && d.secret === env.API_SECRET;
}

// POST /api/extras/commands/poll {id, secret}: claim up to 5 pending, oldest first
export async function handleCommandsPoll(request, env) {
  await ensureExtrasTables(env.DB);
  let d; try { d = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
  if (!agentAuthorized(d, env)) return json({ error: 'unauthorized' }, 401);
  const serverId = String(d.id), now = Date.now();
  await expireStaleCommands(env.DB, serverId, now);
  const { results } = await env.DB.prepare("SELECT id,container,action FROM docker_commands WHERE server_id=? AND status='pending' ORDER BY requested_at ASC LIMIT 5")
    .bind(serverId).all();
  const claimed = [];
  for (const c of results) {
    // Guard on status='pending' so two agents cannot claim the same command.
    const res = await env.DB.prepare("UPDATE docker_commands SET status='running',claimed_at=? WHERE id=? AND status='pending'")
      .bind(now, c.id).run();
    if (res?.meta?.changes === 1) claimed.push({ id: c.id, container: c.container, action: c.action });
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
    .bind(d.ok ? 'done' : 'failed', Date.now(), String(d.result ?? '').slice(0, 500), String(d.command_id), String(d.id)).run();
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

export async function runServiceChecks(env) {
  await ensureExtrasTables(env.DB);
  const now = Date.now();
  const { results } = await env.DB.prepare('SELECT * FROM service_monitors WHERE enabled=1').all();
  for (const m of results) {
    if (now - (m.last_checked || 0) < (m.interval_min || 5) * 60000 - 30000) continue;
    const t0 = Date.now(); let ok = false, error = '';
    try {
      const res = await fetch(m.url, { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'CF-Server-Monitor/status-check' } });
      ok = res.status >= 200 && res.status < 400;
      if (ok && m.keyword) { const body = await res.text(); ok = body.includes(m.keyword); if (!ok) error = 'keyword tidak ditemukan'; }
      if (!ok && !error) error = `HTTP ${res.status}`;
    } catch (e) { error = String(e.message || e).slice(0, 200); }
    const latency = Date.now() - t0, status = ok ? 'up' : 'down';
    const dayTs = Math.floor(now / 86400000) * 86400000;
    await env.DB.batch([
      env.DB.prepare('INSERT INTO service_checks(monitor_id,ts,ok,latency,error) VALUES(?,?,?,?,?)').bind(m.id, now, ok ? 1 : 0, latency, error),
      env.DB.prepare(`INSERT INTO service_checks_daily(monitor_id,day_ts,total,ok_count) VALUES(?,?,1,?)
        ON CONFLICT(monitor_id,day_ts) DO UPDATE SET total=total+1, ok_count=ok_count+excluded.ok_count`)
        .bind(m.id, dayTs, ok ? 1 : 0),
      env.DB.prepare('UPDATE service_monitors SET last_status=?,last_checked=?,last_latency=?,last_error=? WHERE id=?').bind(status, now, latency, error, m.id),
    ]);
    if (m.last_status !== status && m.last_status !== 'unknown') {
      if (!ok) {
        await env.DB.prepare('INSERT INTO service_incidents(monitor_id,started_at,error) VALUES(?,?,?)').bind(m.id, now, error).run();
        await notify(env, `🔴 ${m.name} DOWN (${m.url}) — ${error}`);
      } else {
        await env.DB.prepare('UPDATE service_incidents SET ended_at=? WHERE monitor_id=? AND ended_at IS NULL').bind(now, m.id).run();
        await notify(env, `🟢 ${m.name} pulih (${m.url}), latency ${latency}ms`);
      }
    } else if (!ok && m.last_status === 'unknown') {
      await env.DB.prepare('INSERT INTO service_incidents(monitor_id,started_at,error) VALUES(?,?,?)').bind(m.id, now, error).run();
    }
  }
  // Retention sweep in the first 5 minutes of each hour. Per-monitor
  // deletes use idx_service_checks (monitor_id, ts) / the daily PK, so
  // they read only expired rows; the old `WHERE ts < ?` delete could not
  // use that index and full-scanned 30 days of checks (~43k rows) for
  // every monitor due in that window, every hour.
  if (new Date(now).getUTCMinutes() < 5) {
    const cutoff = now - 30 * 86400000;
    const dayCutoff = Math.floor(cutoff / 86400000) * 86400000;
    const { results: all } = await env.DB.prepare('SELECT id FROM service_monitors').all();
    if (all.length) {
      await env.DB.batch(all.flatMap(m => [
        env.DB.prepare('DELETE FROM service_checks WHERE monitor_id=? AND ts < ?').bind(m.id, cutoff),
        env.DB.prepare('DELETE FROM service_checks_daily WHERE monitor_id=? AND day_ts < ?').bind(m.id, dayCutoff),
      ]));
    }
  }
}

let monitorsCache = { at: 0, data: null };
async function monitorsWithUptime(db) {
  if (monitorsCache.data && Date.now() - monitorsCache.at < 60000) return monitorsCache.data;
  const { results } = await db.prepare('SELECT * FROM service_monitors ORDER BY name').all();
  // Daily buckets: window is the last ~30 days (oldest bucket may start
  // up to a day early). Reads <=31 aggregate rows per monitor instead of
  // ~8.6k raw checks.
  const sinceDay = Math.floor((Date.now() - 30 * 86400000) / 86400000) * 86400000, out = [];
  for (const m of results) {
    const s = await db.prepare('SELECT COALESCE(SUM(total),0) total, COALESCE(SUM(ok_count),0) ok FROM service_checks_daily WHERE monitor_id=? AND day_ts>=?').bind(m.id, sinceDay).first();
    const inc = await db.prepare('SELECT id,started_at,ended_at,error FROM service_incidents WHERE monitor_id=? ORDER BY started_at DESC LIMIT 5').bind(m.id).all();
    out.push({ incidents: inc.results, id: m.id, name: m.name, url: m.url, keyword: m.keyword, interval_min: m.interval_min, enabled: m.enabled,
      status: m.last_status, last_checked: m.last_checked, latency: m.last_latency, error: m.last_error,
      uptime_30d: s.total ? Math.round(10000 * (s.ok || 0) / s.total) / 100 : null });
  }
  monitorsCache = { at: Date.now(), data: out };
  return out;
}

export async function handleMonitorsAPI(request, env, sys) {
  await ensureExtrasTables(env.DB);
  if (request.method === 'GET') return json({ monitors: await monitorsWithUptime(env.DB) });
  if (!await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  let d = {}; try { d = await request.json(); } catch { }
  if (request.method !== 'GET') monitorsCache = { at: 0, data: null };
  if (request.method === 'POST') {
    if (!d.name || !/^https?:\/\//.test(d.url || '')) return json({ error: 'name/url wajib' }, 400);
    const id = crypto.randomUUID();
    await env.DB.prepare('INSERT INTO service_monitors(id,name,url,keyword,interval_min) VALUES(?,?,?,?,?)')
      .bind(id, String(d.name).slice(0, 80), d.url, String(d.keyword || '').slice(0, 120), Math.max(1, d.interval_min || 5)).run();
    return json({ ok: true, id });
  }
  if (request.method === 'PUT' && d.id) {
    await env.DB.prepare('UPDATE service_monitors SET name=?,url=?,keyword=?,interval_min=?,enabled=? WHERE id=?')
      .bind(String(d.name).slice(0, 80), d.url, String(d.keyword || ''), Math.max(1, d.interval_min || 5), d.enabled ? 1 : 0, d.id).run();
    return json({ ok: true });
  }
  if (request.method === 'DELETE' && d.id) {
    await env.DB.batch([env.DB.prepare('DELETE FROM service_monitors WHERE id=?').bind(d.id),
      env.DB.prepare('DELETE FROM service_checks WHERE monitor_id=?').bind(d.id),
      env.DB.prepare('DELETE FROM service_checks_daily WHERE monitor_id=?').bind(d.id)]);
    return json({ ok: true });
  }
  return json({ error: 'method' }, 405);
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
  });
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

export async function handleStatusPage(env) {
  await ensureExtrasTables(env.DB);
  const mons = await monitorsWithUptime(env.DB);
  const rows = mons.map(m => `<div class="card"><b class="${esc(m.status)}">●</b> <b>${esc(m.name)}</b> <small>${esc(m.url)}</small><br><small>Status: ${esc(m.status)} · latency ${m.latency || '-'}ms · uptime 30 hari: ${m.uptime_30d ?? '-'}%${m.error ? ' · ' + esc(m.error) : ''}</small></div>`).join('');
  return page('Status Layanan', `<h1>Status Layanan</h1>${rows}<small>Diperbarui otomatis tiap beberapa menit · CF-Server-Monitor</small>`);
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

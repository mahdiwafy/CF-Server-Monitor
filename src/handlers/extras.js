// Wafy fork extras: SMART/systemd/Docker sidecar data, HTTP service monitors,
// public status page, WhatsApp alert channel. Additive D1 tables only.
import { sendNotification } from '../services/notification.js';
import { loadSettings } from '../utils/settings.js';
import { checkAuth } from '../middleware/auth.js';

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
  ]); await seedMonitors(db); })().catch(err => { extrasTablesReady = null; throw err; });
  }
  return extrasTablesReady;
}

async function notify(env, msg) {
  const settings = await loadSettings(env.DB);
  try { await sendNotification(settings, msg, {}); } catch (e) { console.warn('[extras] notify', e.message); }
  // WhatsApp channel (phase 3): POST to Wafy's wameow bridge with secret header.
  const waUrl = settings.wa_webhook_url, waSecret = settings.wa_webhook_secret;
  if (waUrl && waSecret) {
    try {
      await fetch(waUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WA-Secret': waSecret }, body: JSON.stringify({ text: msg }) });
    } catch (e) { console.warn('[extras] wa notify', e.message); }
  }
}

async function alertOnTransition(env, key, bad, msgBad, msgGood) {
  const row = await env.DB.prepare('SELECT state FROM extras_alert_state WHERE key=?').bind(key).first();
  const prev = row?.state || 'ok';
  const next = bad ? 'bad' : 'ok';
  if (prev !== next) {
    await env.DB.prepare('INSERT INTO extras_alert_state(key,state,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at').bind(key, next, Date.now()).run();
    await notify(env, bad ? msgBad : msgGood);
  }
}

// Phase 1: sidecar POST /api/extras/report {id, secret, smart:[], systemd_failed:[], containers:[]}
export async function handleExtrasReport(request, env) {
  await ensureExtrasTables(env.DB);
  let data; try { data = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
  if (!data.id || data.secret !== env.API_SECRET) return json({ error: 'unauthorized' }, 401);
  const arr = (v, n) => Array.isArray(v) ? v.slice(0, n) : [];
  const clean = {
    smart: arr(data.smart, 32).filter(d => d && (d.model || d.temp_c != null || d.power_on_hours != null)),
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
  };
  await env.DB.prepare('INSERT INTO server_extras(server_id,data,updated_at) VALUES(?,?,?) ON CONFLICT(server_id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at')
    .bind(String(data.id), JSON.stringify(clean), Date.now()).run();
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

export async function handleExtrasList(request, env, sys) {
  await ensureExtrasTables(env.DB);
  if (sys?.is_public !== 'true' && !await checkAuth(request, env, sys)) return json({ error: 'unauthorized' }, 401);
  const { results } = await env.DB.prepare('SELECT e.server_id,e.data,e.updated_at,s.name FROM server_extras e LEFT JOIN servers s ON s.id=e.server_id').all();
  return json({ servers: results.map(r => ({ id: r.server_id, name: r.name || r.server_id, updated_at: r.updated_at, ...JSON.parse(r.data || '{}') })) });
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
    const stmts = [
      env.DB.prepare('INSERT INTO service_checks(monitor_id,ts,ok,latency,error) VALUES(?,?,?,?,?)').bind(m.id, now, ok ? 1 : 0, latency, error),
      env.DB.prepare('UPDATE service_monitors SET last_status=?,last_checked=?,last_latency=?,last_error=? WHERE id=?').bind(status, now, latency, error, m.id),
    ];
    // Retention sweep once an hour, not on every 5-minute check.
    if (new Date(now).getUTCMinutes() < 5) {
      stmts.push(env.DB.prepare('DELETE FROM service_checks WHERE ts < ?').bind(now - 30 * 86400000));
    }
    await env.DB.batch(stmts);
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
}

let monitorsCache = { at: 0, data: null };
async function monitorsWithUptime(db) {
  if (monitorsCache.data && Date.now() - monitorsCache.at < 60000) return monitorsCache.data;
  const { results } = await db.prepare('SELECT * FROM service_monitors ORDER BY name').all();
  const since = Date.now() - 30 * 86400000, out = [];
  for (const m of results) {
    const s = await db.prepare('SELECT COUNT(*) total, SUM(ok) ok FROM service_checks WHERE monitor_id=? AND ts>?').bind(m.id, since).first();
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
      env.DB.prepare('DELETE FROM service_checks WHERE monitor_id=?').bind(d.id)]);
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

const page = (title, body) => new Response(`<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>body{font-family:system-ui;background:#0f172a;color:#e2e8f0;margin:0;padding:24px}h1{font-size:20px}.card{background:#1e293b;border-radius:12px;padding:16px;margin:12px 0}.up{color:#4ade80}.down{color:#f87171}.unknown{color:#facc15}small{color:#94a3b8}table{width:100%;border-collapse:collapse}td,th{padding:6px;text-align:left;font-size:14px}</style></head><body>${body}</body></html>`,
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

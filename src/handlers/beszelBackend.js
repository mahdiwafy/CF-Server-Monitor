// Beszel-style backend APIs (fork): alert rules/history/ack/snooze,
// notification channels, read-only API tokens, pause/resume, users/roles
// foundation, backup export/import, read-only v1 status.
// Admin CRUD requires the existing admin JWT; read endpoints also accept a
// read-only cfsm_ API token. No frontend/collector changes here.
import { checkAuth, checkViewerAuth } from '../middleware/auth.js';
import { sendNotification, getAlertChannelStatus } from '../services/notification.js';
import { loadSettings, loadSiteSettings, IMPORTABLE_SITE_FIELDS, IMPORTABLE_APPEARANCE_FIELDS, loadAppearanceOptions } from '../utils/settings.js';
import { getAllServers, clearServersListCache } from '../utils/cache.js';
import { getLatestMetricsForAllServers } from '../database/schema.js';
import { hashPassword } from '../utils/common.js';
import {
  ensureBeszelTables, validateAlertRuleInput, metricValue, compareValue,
  evaluateRuleState, ruleSnoozed, validateChannelInput, channelConfigComplete,
  publicChannel, channelToSettings, getEnabledChannels, invalidateChannelCache,
  generateApiToken, sha256Hex, verifyApiToken, publicToken,
  validateUserInput, publicUser, getPausedServerIds, invalidatePausedCache,
} from '../services/beszelStore.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});
const now = () => Date.now();
async function body(request) {
  try { return await request.json(); } catch { return null; }
}
const isAdmin = (request, env, sys) => checkAuth(request, env, sys);
async function canRead(request, env, sys) {
  if (await checkViewerAuth(request, env, sys)) return true;
  return Boolean(await verifyApiToken(request, env.DB));
}
function redactError(err, secrets = []) {
  let safe = String(err?.message || err || 'error');
  for (const s of secrets) if (s) safe = safe.split(String(s)).join('[redacted]');
  return safe.slice(0, 300);
}

// Send one alert message: enabled channels if any exist, else the legacy
// single channel from settings (unchanged behaviour when no channels CRUD
// rows are enabled). Returns null on delivery, error string otherwise.
export async function sendAlertNotification(env, settings, msg, context = {}) {
  const channels = await getEnabledChannels(env.DB);
  if (channels.length) {
    // Fan-out lives in sendNotification (db arg) so legacy cron alerts
    // (offline/resource/traffic/expiry) reach the same channels.
    return sendNotification(settings, msg, context, env.DB, env);
  }
  {
    const err = await sendNotification(settings, msg, context, env.DB, env);
    if (settings?.wa_webhook_url && settings?.wa_webhook_secret) {
      try {
        const res = await fetch(settings.wa_webhook_url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-WA-Secret': settings.wa_webhook_secret },
          body: JSON.stringify({ text: msg }),
        });
        if (res.ok) return null;
      } catch { /* fall through to err */ }
    }
    return err || null;
  }
}
async function sendToChannel(env, ch, baseSettings, msg, context = {}) {
  let cfg = {};
  try { cfg = JSON.parse(ch.config || '{}'); } catch { /* empty */ }
  if (!channelConfigComplete(ch.type, cfg)) return `channel ${ch.name} belum lengkap`;
  if (ch.type === 'whatsapp') {
    try {
      const res = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-WA-Secret': cfg.secret },
        body: JSON.stringify({ text: msg }),
      });
      return res.ok ? null : `whatsapp HTTP ${res.status}`;
    } catch (e) { return redactError(e, [cfg.url, cfg.secret]); }
  }
  const err = await sendNotification(channelToSettings(ch, baseSettings), msg, context);
  return err ? redactError(err, [cfg.bot_token, cfg.url, cfg.smtp_url, cfg.secret]) : null;
}

// ---------- cron evaluator ----------
// Reads enabled rules (indexed; 0 rows idle), latest metrics via the cached
// per-server PK lookup (no raw scan), extras payloads for container/systemd/
// smart. Paused servers and snoozed rules never notify.
export async function evaluateAlertRules(env, nowMs = now()) {
  // Never break the rest of the cron minute (offline/service checks).
  try { return await evaluateAlertRulesInner(env, nowMs); }
  catch (e) { console.warn('[alert-rules] evaluate failed:', redactError(e)); return { evaluated: 0, fired: 0, recovered: 0, error: true }; }
}
async function evaluateAlertRulesInner(env, nowMs) {
  await ensureBeszelTables(env.DB);
  const { results: rules } = await env.DB.prepare(
    'SELECT * FROM alert_rules WHERE enabled=1 ORDER BY server_id, created_at').all();
  if (!rules.length) return { evaluated: 0, fired: 0, recovered: 0 };
  const paused = await getPausedServerIds(env.DB, nowMs);
  const active = rules.filter(r => !paused.has(String(r.server_id)));
  if (!active.length) return { evaluated: 0, fired: 0, recovered: 0 };

  const servers = await getAllServers(env.DB);
  const nameOf = new Map(servers.map(s => [String(s.id), s.name || s.id]));
  const needExtras = active.some(r => ['container', 'systemd', 'smart'].includes(r.metric));
  const [latestMap, extrasMap] = await Promise.all([
    getLatestMetricsForAllServers(env.DB),
    needExtras ? loadExtrasMap(env.DB, [...new Set(active.map(r => r.server_id))]) : Promise.resolve(new Map()),
  ]);
  let settings = null, fired = 0, recovered = 0;
  const getSettings = async () => (settings ??= await loadSettings(env.DB));

  for (const rule of active) {
    const value = metricValue(rule.metric, latestMap.get(rule.server_id), extrasMap.get(rule.server_id), nowMs);
    const breached = compareValue(value, rule.operator, rule.threshold);
    const t = evaluateRuleState(rule, breached, nowMs);
    const snoozed = ruleSnoozed(rule, nowMs);
    let lastNotified = rule.last_notified_at || 0;
    if (t.action && !snoozed) {
      const name = nameOf.get(String(rule.server_id)) || rule.server_id;
      const label = rule.name || rule.metric;
      const msg = t.action === 'recover'
        ? `✅ ${name}: ${label} pulih (${rule.metric}=${fmt(value)}, threshold ${rule.operator} ${rule.threshold})`
        : `⚠️ ${name}: ${label} (${rule.metric}=${fmt(value)}, threshold ${rule.operator} ${rule.threshold})`;
      const err = await sendAlertNotification(env, await getSettings(), msg, {
        event: t.action === 'recover' ? 'alert_recovered' : 'alert',
        emoji: t.action === 'recover' ? '✅' : '⚠️', clients: [name], count: 1, message: msg,
      });
      if (!err) lastNotified = nowMs;
      else console.warn('[alert-rules] notify failed:', redactError(err));
    }
    if (t.action === 'fire') {
      fired++;
      await env.DB.prepare(`INSERT INTO alert_events(rule_id,server_id,metric,status,value,threshold,message,started_at,snoozed_until)
        VALUES(?,?,?,?,?,?,?,?,?)`).bind(rule.id, rule.server_id, rule.metric, 'firing', value, rule.threshold,
        `${rule.name || rule.metric} ${rule.metric}=${fmt(value)} ${rule.operator} ${rule.threshold}`, nowMs, rule.snoozed_until || 0).run();
    } else if (t.action === 'recover') {
      recovered++;
      await env.DB.prepare(`UPDATE alert_events SET status='resolved',resolved_at=?
        WHERE id=(SELECT id FROM alert_events WHERE rule_id=? AND status='firing' ORDER BY started_at DESC LIMIT 1)`)
        .bind(nowMs, rule.id).run();
    }
    // D1 budget: this UPDATE ran every cron minute per rule (1,440
    // writes/day/rule) even when nothing changed. Persist only on state
    // transition/action, or as an hourly heartbeat for last_value.
    const stateChanged = t.state !== (rule.state || 'ok') || t.action
      || lastNotified !== (rule.last_notified_at || 0);
    if (stateChanged || nowMs - (rule.last_evaluated_at || 0) >= 3600000) {
      await env.DB.prepare(`UPDATE alert_rules SET state=?,state_since=?,last_value=?,last_evaluated_at=?,last_notified_at=?,updated_at=? WHERE id=?`)
        .bind(t.state, t.state_since, value, nowMs, lastNotified, nowMs, rule.id).run();
    }
  }
  if (new Date(nowMs).getUTCMinutes() < 2) {
    await env.DB.prepare('DELETE FROM alert_events WHERE started_at < ?')
      .bind(nowMs - 180 * 86400000).run().catch(() => {});
  }
  return { evaluated: active.length, fired, recovered };
}
const fmt = v => (v === null || v === undefined ? '-' : Math.round(Number(v) * 100) / 100);
async function loadExtrasMap(db, ids) {
  const map = new Map();
  if (!ids.length) return map;
  try {
    const { results } = await db.prepare(
      `SELECT server_id,data FROM server_extras WHERE server_id IN (${ids.map(() => '?').join(',')})`)
      .bind(...ids).all();
    for (const r of results) { try { map.set(r.server_id, JSON.parse(r.data || '{}')); } catch { /* skip */ } }
  } catch { /* extras table may not exist yet */ }
  return map;
}

// ---------- routing ----------
export function isBeszelPath(path) {
  return path.startsWith('/api/alerts/rules') || path.startsWith('/api/alerts/events')
    || path.startsWith('/api/notification-channels') || path.startsWith('/api/api-tokens')
    || (path.startsWith('/api/servers/') && /\/(pause|resume)$/.test(path))
    || path === '/api/servers/paused' || path.startsWith('/api/users')
    || path === '/api/admin/export' || path === '/api/admin/import'
    || path === '/api/v1/status' || path === '/api/v1/alerts';
}

export async function handleBeszelAPI(request, env, sys, url) {
  const path = url.pathname, method = request.method;
  await ensureBeszelTables(env.DB);
  const seg = path.split('/').filter(Boolean);

  if (path === '/api/v1/status' && method === 'GET') {
    if (!await canRead(request, env, sys)) return json({ error: 'unauthorized' }, 401);
    const [servers, latestMap, paused] = await Promise.all([
      getAllServers(env.DB, true), getLatestMetricsForAllServers(env.DB), getPausedServerIds(env.DB),
    ]);
    const t = now();
    return json({
      ok: true, generated_at: t,
      servers: servers.map(s => {
        const m = latestMap.get(s.id);
        const isPaused = paused.has(String(s.id));
        return {
          id: s.id, name: s.name, group: s.server_group, region: s.region,
          paused: isPaused,
          status: isPaused ? 'paused' : (m && t - m.timestamp < 360000 ? 'online' : 'offline'),
          last_report_at: m?.timestamp || null,
          cpu: m?.cpu ?? null,
          ram_pct: m?.ram_total ? fmt(m.ram_used / m.ram_total * 100) : null,
          disk_pct: m?.disk_total ? fmt(m.disk_used / m.disk_total * 100) : null,
          net_in_mbps: m ? fmt((m.net_in_speed || 0) * 8 / 1e6) : null,
          net_out_mbps: m ? fmt((m.net_out_speed || 0) * 8 / 1e6) : null,
        };
      }),
    });
  }
  if (path === '/api/v1/alerts' && method === 'GET') {
    if (!await canRead(request, env, sys)) return json({ error: 'unauthorized' }, 401);
    return listEvents(env, url);
  }

  if (!await isAdmin(request, env, sys)) return json({ error: 'unauthorized' }, 401);

  if (seg[1] === 'alerts' && seg[2] === 'rules') {
    if (method === 'GET' && !seg[3]) {
      const serverId = url.searchParams.get('server_id');
      const q = serverId
        ? env.DB.prepare('SELECT * FROM alert_rules WHERE server_id=? ORDER BY created_at').bind(serverId)
        : env.DB.prepare('SELECT * FROM alert_rules ORDER BY server_id, created_at LIMIT 500');
      const { results } = await q.all();
      return json({ ok: true, rules: results.map(publicRule) });
    }
    if (method === 'POST' && !seg[3]) {
      const v = validateAlertRuleInput(await body(request));
      if (v.error) return json({ error: v.error }, 400);
      if (!await serverExists(env, v.value.server_id)) return json({ error: 'server tidak ditemukan' }, 404);
      const id = crypto.randomUUID(), t = now();
      const r = { id, name: v.value.name || `${v.value.metric} alert`, ...v.value, created_at: t, updated_at: t };
      await env.DB.prepare(`INSERT INTO alert_rules(id,server_id,name,metric,operator,threshold,duration_min,repeat_min,enabled,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).bind(id, r.server_id, r.name, r.metric, r.operator, r.threshold,
        r.duration_min, r.repeat_min, r.enabled, t, t).run();
      return json({ ok: true, rule: publicRule({ ...r, state: 'ok', state_since: 0, last_value: null, snoozed_until: 0, acked_at: 0 }) }, 201);
    }
    if (seg[3] && (method === 'PUT' || method === 'PATCH')) {
      const existing = await env.DB.prepare('SELECT * FROM alert_rules WHERE id=?').bind(seg[3]).first();
      if (!existing) return json({ error: 'rule tidak ditemukan' }, 404);
      const d = await body(request) || {};
      const v = validateAlertRuleInput({ ...existing, ...d });
      if (v.error) return json({ error: v.error }, 400);
      if (!await serverExists(env, v.value.server_id)) return json({ error: 'server tidak ditemukan' }, 404);
      await env.DB.prepare(`UPDATE alert_events SET status='resolved',resolved_at=? WHERE rule_id=? AND status='firing'`).bind(now(), seg[3]).run();
      await env.DB.prepare(`UPDATE alert_rules SET server_id=?,name=?,metric=?,operator=?,threshold=?,duration_min=?,repeat_min=?,enabled=?,state='ok',state_since=0,updated_at=? WHERE id=?`)
        .bind(v.value.server_id, v.value.name || existing.name, v.value.metric, v.value.operator, v.value.threshold,
          v.value.duration_min, v.value.repeat_min, v.value.enabled, now(), seg[3]).run();
      const row = await env.DB.prepare('SELECT * FROM alert_rules WHERE id=?').bind(seg[3]).first();
      return json({ ok: true, rule: publicRule(row) });
    }
    if (seg[3] && method === 'DELETE') {
      await env.DB.prepare(`UPDATE alert_events SET status='resolved',resolved_at=? WHERE rule_id=? AND status='firing'`).bind(now(), seg[3]).run();
      const res = await env.DB.prepare('DELETE FROM alert_rules WHERE id=?').bind(seg[3]).run();
      return res?.meta?.changes ? json({ ok: true }) : json({ error: 'rule tidak ditemukan' }, 404);
    }
    if (seg[3] && seg[4] === 'ack' && method === 'POST') {
      const t = now();
      const res = await env.DB.prepare('UPDATE alert_rules SET acked_at=? WHERE id=?').bind(t, seg[3]).run();
      if (!res?.meta?.changes) return json({ error: 'rule tidak ditemukan' }, 404);
      await env.DB.prepare(`UPDATE alert_events SET acked_at=? WHERE rule_id=? AND status='firing'`).bind(t, seg[3]).run();
      return json({ ok: true, acked_at: t });
    }
    if (seg[3] && seg[4] === 'snooze' && method === 'POST') {
      const d = await body(request) || {};
      const minutes = Math.min(10080, Math.max(0, Math.round(Number(d.minutes ?? 60)) || 0));
      const until = minutes ? now() + minutes * 60000 : 0;
      const res = await env.DB.prepare('UPDATE alert_rules SET snoozed_until=? WHERE id=?').bind(until, seg[3]).run();
      return res?.meta?.changes ? json({ ok: true, snoozed_until: until || null }) : json({ error: 'rule tidak ditemukan' }, 404);
    }
  }
  if (seg[1] === 'alerts' && seg[2] === 'events') {
    if (method === 'GET' && !seg[3]) return listEvents(env, url);
    if (seg[3] && seg[4] === 'ack' && method === 'POST') {
      const t = now();
      const res = await env.DB.prepare('UPDATE alert_events SET acked_at=? WHERE id=?').bind(t, seg[3]).run();
      return res?.meta?.changes ? json({ ok: true, acked_at: t }) : json({ error: 'event tidak ditemukan' }, 404);
    }
    if (seg[3] && seg[4] === 'snooze' && method === 'POST') {
      const d = await body(request) || {};
      const minutes = Math.min(10080, Math.max(1, Math.round(Number(d.minutes ?? 60)) || 60));
      const until = now() + minutes * 60000;
      const ev = await env.DB.prepare('SELECT rule_id FROM alert_events WHERE id=?').bind(seg[3]).first();
      if (!ev) return json({ error: 'event tidak ditemukan' }, 404);
      await env.DB.prepare('UPDATE alert_events SET snoozed_until=? WHERE id=?').bind(until, seg[3]).run();
      if (ev.rule_id) await env.DB.prepare('UPDATE alert_rules SET snoozed_until=? WHERE id=?').bind(until, ev.rule_id).run();
      return json({ ok: true, snoozed_until: until });
    }
  }
  if (seg[1] === 'notification-channels') {
    if (method === 'GET' && !seg[2]) {
      const { results } = await env.DB.prepare('SELECT * FROM notification_channels ORDER BY created_at LIMIT 100').all();
      const settings = await loadSiteSettings(env.DB, { forceRefresh: true });
      return json({
        ok: true, channels: results.map(publicChannel),
        legacy: { id: 'legacy', ...getAlertChannelStatus(settings), note: 'channel lama dari settings; dipakai bila tidak ada channel enabled' },
      });
    }
    if (method === 'POST' && !seg[2]) {
      const v = validateChannelInput(await body(request));
      if (v.error) return json({ error: v.error }, 400);
      if (!channelConfigComplete(v.value.type, v.value.config))
        return json({ error: `config ${v.value.type} belum lengkap` }, 400);
      const id = crypto.randomUUID(), t = now();
      await env.DB.prepare('INSERT INTO notification_channels(id,name,type,config,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
        .bind(id, v.value.name, v.value.type, JSON.stringify(v.value.config), v.value.enabled, t, t).run();
      invalidateChannelCache();
      const row = await env.DB.prepare('SELECT * FROM notification_channels WHERE id=?').bind(id).first();
      return json({ ok: true, channel: publicChannel(row) }, 201);
    }
    if (seg[2] && (method === 'PUT' || method === 'PATCH')) {
      const existing = await env.DB.prepare('SELECT * FROM notification_channels WHERE id=?').bind(seg[2]).first();
      if (!existing) return json({ error: 'channel tidak ditemukan' }, 404);
      const d = await body(request) || {};
      const v = validateChannelInput({ name: existing.name, type: existing.type, enabled: existing.enabled, ...d });
      if (v.error) return json({ error: v.error }, 400);
      let oldCfg = {}; try { oldCfg = JSON.parse(existing.config || '{}'); } catch { /* empty */ }
      const cfg = { ...oldCfg };
      for (const [k, val] of Object.entries(v.value.config || {})) if (val !== '') cfg[k] = val;
      if (!channelConfigComplete(v.value.type, cfg)) return json({ error: `config ${v.value.type} belum lengkap` }, 400);
      await env.DB.prepare('UPDATE notification_channels SET name=?,type=?,config=?,enabled=?,updated_at=? WHERE id=?')
        .bind(v.value.name, v.value.type, JSON.stringify(cfg), v.value.enabled, now(), seg[2]).run();
      invalidateChannelCache();
      const row = await env.DB.prepare('SELECT * FROM notification_channels WHERE id=?').bind(seg[2]).first();
      return json({ ok: true, channel: publicChannel(row) });
    }
    if (seg[2] && method === 'DELETE') {
      const res = await env.DB.prepare('DELETE FROM notification_channels WHERE id=?').bind(seg[2]).run();
      invalidateChannelCache();
      return res?.meta?.changes ? json({ ok: true }) : json({ error: 'channel tidak ditemukan' }, 404);
    }
    if (seg[2] && seg[3] === 'test' && method === 'POST') {
      const row = await env.DB.prepare('SELECT * FROM notification_channels WHERE id=?').bind(seg[2]).first();
      if (!row) return json({ error: 'channel tidak ditemukan' }, 404);
      const settings = await loadSettings(env.DB);
      const msg = `🔔 Tes channel "${row.name}" dari CF-Server-Monitor — berfungsi.`;
      const err = await sendToChannel(env, row, settings, msg, { event: 'test', emoji: '🔔', clients: ['CF Server Monitor'], count: 1, message: msg });
      return err ? json({ ok: false, sent: false, error: err }, 502) : json({ ok: true, sent: true, channel: publicChannel(row) });
    }
  }
  if (seg[1] === 'api-tokens') {
    if (method === 'GET' && !seg[2]) {
      const { results } = await env.DB.prepare(
        'SELECT id,name,prefix,scope,expires_at,last_used_at,created_at,revoked_at FROM api_tokens ORDER BY created_at DESC LIMIT 100').all();
      return json({ ok: true, tokens: results.map(publicToken) });
    }
    if (method === 'POST' && !seg[2]) {
      const d = await body(request) || {};
      const name = String(d.name || '').trim().slice(0, 80);
      if (!name) return json({ error: 'name wajib' }, 400);
      const days = Math.min(3650, Math.max(0, Math.round(Number(d.expires_days) || 0)));
      const token = generateApiToken(), id = crypto.randomUUID(), t = now();
      const expires = days ? t + days * 86400000 : 0;
      await env.DB.prepare('INSERT INTO api_tokens(id,name,token_hash,prefix,scope,expires_at,created_at) VALUES(?,?,?,?,?,?,?)')
        .bind(id, name, await sha256Hex(token), token.slice(0, 12), 'read', expires, t).run();
      return json({ ok: true, token, token_info: publicToken({ id, name, prefix: token.slice(0, 12), scope: 'read', expires_at: expires, created_at: t }) }, 201);
    }
    if (seg[2] && method === 'DELETE') {
      const res = await env.DB.prepare('UPDATE api_tokens SET revoked_at=? WHERE id=? AND revoked_at=0').bind(now(), seg[2]).run();
      return res?.meta?.changes ? json({ ok: true, revoked: true }) : json({ error: 'token tidak ditemukan/sudah dicabut' }, 404);
    }
  }
  if (path === '/api/servers/paused' && method === 'GET') {
    const { results } = await env.DB.prepare('SELECT * FROM server_state WHERE paused=1').all();
    const t = now();
    return json({ ok: true, paused: results.filter(r => !r.paused_until || r.paused_until > t) });
  }
  if (seg[1] === 'servers' && seg[2] && (seg[3] === 'pause' || seg[3] === 'resume') && method === 'POST') {
    const serverId = decodeURIComponent(seg[2]);
    if (!await serverExists(env, serverId)) return json({ error: 'server tidak ditemukan' }, 404);
    const d = await body(request) || {};
    const t = now();
    if (seg[3] === 'pause') {
      const minutes = Math.min(43200, Math.max(0, Math.round(Number(d.minutes) || 0)));
      const until = minutes ? t + minutes * 60000 : 0;
      await env.DB.prepare(`INSERT INTO server_state(server_id,paused,paused_at,paused_until,reason,updated_at) VALUES(?,1,?,?,?,?)
        ON CONFLICT(server_id) DO UPDATE SET paused=1,paused_at=excluded.paused_at,paused_until=excluded.paused_until,reason=excluded.reason,updated_at=excluded.updated_at`)
        .bind(serverId, t, until, String(d.reason || '').slice(0, 200), t).run();
      invalidatePausedCache(); clearServersListCache();
      return json({ ok: true, server_id: serverId, paused: true, paused_until: until || null });
    }
    await env.DB.prepare(`INSERT INTO server_state(server_id,paused,updated_at) VALUES(?,0,?)
      ON CONFLICT(server_id) DO UPDATE SET paused=0,paused_until=0,updated_at=excluded.updated_at`)
      .bind(serverId, t).run();
    invalidatePausedCache(); clearServersListCache();
    return json({ ok: true, server_id: serverId, paused: false });
  }
  if (seg[1] === 'users') {
    if (method === 'GET' && !seg[2]) {
      const { results } = await env.DB.prepare('SELECT * FROM users ORDER BY created_at LIMIT 200').all();
      return json({ ok: true, users: results.map(publicUser), login_note: 'login multi-user aktif: users dicek dulu, fallback admin legacy + passkey' });
    }
    if (method === 'POST' && !seg[2]) {
      const v = validateUserInput(await body(request));
      if (v.error) return json({ error: v.error }, 400);
      const id = crypto.randomUUID(), t = now();
      try {
        await env.DB.prepare('INSERT INTO users(id,username,role,password_hash,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
          .bind(id, v.value.username, v.value.role,
            v.value.password ? await hashPassword(v.value.password) : null, v.value.enabled, t, t).run();
      } catch (e) {
        if (/unique/i.test(e.message)) return json({ error: 'username sudah dipakai' }, 409);
        throw e;
      }
      const row = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(id).first();
      return json({ ok: true, user: publicUser(row) }, 201);
    }
    if (seg[2] && (method === 'PUT' || method === 'PATCH')) {
      const existing = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(seg[2]).first();
      if (!existing) return json({ error: 'user tidak ditemukan' }, 404);
      const d = await body(request) || {};
      const v = validateUserInput({ username: existing.username, role: existing.role, enabled: existing.enabled, ...d });
      if (v.error) return json({ error: v.error }, 400);
      try {
        await env.DB.prepare('UPDATE users SET username=?,role=?,enabled=?,password_hash=?,updated_at=? WHERE id=?')
          .bind(v.value.username, v.value.role, v.value.enabled,
            v.value.password ? await hashPassword(v.value.password) : existing.password_hash, now(), seg[2]).run();
      } catch (e) {
        if (/unique/i.test(e.message)) return json({ error: 'username sudah dipakai' }, 409);
        throw e;
      }
      const row = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(seg[2]).first();
      return json({ ok: true, user: publicUser(row) });
    }
    if (seg[2] && method === 'DELETE') {
      const res = await env.DB.prepare('DELETE FROM users WHERE id=?').bind(seg[2]).run();
      return res?.meta?.changes ? json({ ok: true }) : json({ error: 'user tidak ditemukan' }, 404);
    }
  }
  if (path === '/api/admin/export' && method === 'GET') return exportBackup(env, url);
  if (path === '/api/admin/import' && method === 'POST') return importBackup(request, env);

  return json({ error: 'not found' }, 404);
}

function publicRule(r) {
  return {
    id: r.id, server_id: r.server_id, name: r.name, metric: r.metric, operator: r.operator,
    threshold: r.threshold, duration_min: r.duration_min, repeat_min: r.repeat_min,
    enabled: Boolean(r.enabled), state: r.state, state_since: r.state_since || null,
    last_value: r.last_value ?? null, last_evaluated_at: r.last_evaluated_at || null,
    acked_at: r.acked_at || null, snoozed_until: r.snoozed_until || null,
    created_at: r.created_at, updated_at: r.updated_at,
  };
}
async function serverExists(env, id) {
  const row = await env.DB.prepare('SELECT id FROM servers WHERE id=?').bind(id).first().catch(() => null);
  return Boolean(row);
}
async function listEvents(env, url) {
  const limit = Math.min(200, Math.max(1, Math.round(Number(url.searchParams.get('limit')) || 50)));
  const serverId = url.searchParams.get('server_id');
  const status = url.searchParams.get('status');
  let q, binds;
  if (serverId) {
    q = 'SELECT * FROM alert_events WHERE server_id=? ORDER BY started_at DESC LIMIT ?'; binds = [serverId, limit];
  } else if (status) {
    q = 'SELECT * FROM alert_events WHERE status=? ORDER BY started_at DESC LIMIT ?'; binds = [status, limit];
  } else {
    q = 'SELECT * FROM alert_events ORDER BY started_at DESC LIMIT ?'; binds = [limit];
  }
  const { results } = await env.DB.prepare(q).bind(...binds).all();
  return json({ ok: true, events: results });
}

// Settings fields that must never leave in a backup file (the existing
// export_servers action keeps some of these for same-account migration;
// this export is stricter — re-enter secrets after import).
const EXPORT_SECRET_FIELDS = new Set([
  'tg_bot_token', 'notification_webhook_url', 'notification_webhook_headers',
  'cloudflare_token', 'wa_webhook_secret',
]);
async function exportBackup(env, url) {
  const historyDays = Math.min(3650, Math.max(0, Math.round(Number(url.searchParams.get('history_days') ?? 30)) || 0));
  const maxRows = Math.min(20000, Math.max(0, Math.round(Number(url.searchParams.get('history_limit') ?? 5000)) || 0));
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const push = s => controller.enqueue(enc.encode(s));
      try {
        const [servers, site, appearance, rules, channels, monitors, paused, users, tokens] = await Promise.all([
          env.DB.prepare('SELECT * FROM servers ORDER BY sort_order ASC LIMIT 1000').all(),
          loadSiteSettings(env.DB), loadAppearanceOptions(env.DB),
          env.DB.prepare('SELECT * FROM alert_rules ORDER BY created_at LIMIT 500').all(),
          env.DB.prepare('SELECT * FROM notification_channels ORDER BY created_at LIMIT 100').all(),
          env.DB.prepare('SELECT id,name,url,keyword,interval_min,enabled FROM service_monitors ORDER BY name LIMIT 500').all().catch(() => ({ results: [] })),
          env.DB.prepare('SELECT * FROM server_state WHERE paused=1').all(),
          env.DB.prepare('SELECT * FROM users ORDER BY created_at LIMIT 200').all(),
          env.DB.prepare('SELECT id,name,prefix,scope,expires_at,created_at,revoked_at FROM api_tokens LIMIT 100').all(),
        ]);
        const siteOut = {}, appOut = {};
        for (const f of IMPORTABLE_SITE_FIELDS)
          if (site[f] !== undefined && !EXPORT_SECRET_FIELDS.has(f)) siteOut[f] = site[f];
        for (const f of IMPORTABLE_APPEARANCE_FIELDS)
          if (appearance[f] !== undefined) appOut[f] = appearance[f];
        push(JSON.stringify({
          format: 'cfsm-beszel-backup', version: 1, exported_at: now(),
          servers: (servers.results || []).map(({ traffic_alert_state, ...s }) => s),
          settings: { site: siteOut, appearance: appOut },
          alert_rules: rules.results.map(publicRule),
          notification_channels: channels.results.map(publicChannel),
          service_monitors: monitors.results,
          paused_servers: paused.results,
          users: users.results.map(publicUser),
          api_tokens: tokens.results.map(publicToken),
        }).slice(0, -1));
        push(',"history_aggregate":[');
        let written = 0, truncated = false;
        if (historyDays > 0 && maxRows > 0) {
          const since = now() - historyDays * 86400000;
          for (const table of ['metrics_daily', 'metrics_hourly']) {
            try {
              const { results } = await env.DB.prepare(
                `SELECT server_id,ts,samples,cpu,cpu_max,ram_used,disk_used,net_in_speed,net_out_speed FROM ${table} WHERE ts>=? ORDER BY ts ASC LIMIT ?`)
                .bind(since, maxRows + 1).all();
              for (const row of results) {
                if (written >= maxRows) { truncated = true; break; }
                push((written ? ',' : '') + JSON.stringify({ granularity: table === 'metrics_daily' ? 'daily' : 'hourly', ...row }));
                written++;
              }
              if (written > 0) break; // daily empty -> try hourly
            } catch { /* aggregate table may not exist yet; try next */ }
          }
        }
        push(`],"history_rows":${written},"history_truncated":${truncated}}`);
      } catch (e) {
        push(JSON.stringify({ error: redactError(e) }));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'Content-Disposition': 'attachment; filename="cfsm-backup.json"',
    },
  });
}

// Merge-import of the new config entities only. Servers/settings import
// already exists (admin action import_servers) and is not duplicated.
// Existing rows are never overwritten; channels import disabled because
// secrets are not in the export; users import without passwords.
async function importBackup(request, env) {
  const d = await body(request);
  const cfg = d?.config && typeof d.config === 'object' ? d.config : d;
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return json({ error: 'body harus objek backup' }, 400);
  const counts = { alert_rules: 0, notification_channels: 0, service_monitors: 0, paused_servers: 0, users: 0, skipped: 0 };
  const t = now();
  for (const r of (Array.isArray(cfg.alert_rules) ? cfg.alert_rules.slice(0, 500) : [])) {
    const v = validateAlertRuleInput(r);
    if (v.error || !await serverExists(env, v.value.server_id)) { counts.skipped++; continue; }
    const res = await env.DB.prepare(`INSERT OR IGNORE INTO alert_rules(id,server_id,name,metric,operator,threshold,duration_min,repeat_min,enabled,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).bind(
      String(r.id || crypto.randomUUID()).slice(0, 64), v.value.server_id, v.value.name || `${v.value.metric} alert`,
      v.value.metric, v.value.operator, v.value.threshold, v.value.duration_min, v.value.repeat_min, v.value.enabled, t, t).run();
    if (res?.meta?.changes) counts.alert_rules++; else counts.skipped++;
  }
  for (const c of (Array.isArray(cfg.notification_channels) ? cfg.notification_channels.slice(0, 100) : [])) {
    const v = validateChannelInput({ name: c?.name, type: c?.type, config: {} });
    if (v.error) { counts.skipped++; continue; }
    const res = await env.DB.prepare('INSERT OR IGNORE INTO notification_channels(id,name,type,config,enabled,created_at,updated_at) VALUES(?,?,?,?,0,?,?)')
      .bind(String(c.id || crypto.randomUUID()).slice(0, 64), v.value.name, v.value.type, '{}', t, t).run();
    if (res?.meta?.changes) counts.notification_channels++; else counts.skipped++;
  }
  for (const m of (Array.isArray(cfg.service_monitors) ? cfg.service_monitors.slice(0, 500) : [])) {
    if (!m?.name || !/^https?:\/\//.test(m.url || '')) { counts.skipped++; continue; }
    try {
      const res = await env.DB.prepare('INSERT OR IGNORE INTO service_monitors(id,name,url,keyword,interval_min,enabled) VALUES(?,?,?,?,?,?)')
        .bind(String(m.id || crypto.randomUUID()).slice(0, 64), String(m.name).slice(0, 80), m.url,
          String(m.keyword || '').slice(0, 120), Math.max(1, Math.round(Number(m.interval_min) || 5)), m.enabled ? 1 : 0).run();
      if (res?.meta?.changes) counts.service_monitors++; else counts.skipped++;
    } catch { counts.skipped++; }
  }
  for (const p of (Array.isArray(cfg.paused_servers) ? cfg.paused_servers.slice(0, 1000) : [])) {
    const sid = String(p?.server_id || '');
    if (!sid || !await serverExists(env, sid)) { counts.skipped++; continue; }
    await env.DB.prepare(`INSERT INTO server_state(server_id,paused,paused_at,paused_until,reason,updated_at) VALUES(?,1,?,?,?,?)
      ON CONFLICT(server_id) DO UPDATE SET paused=1,paused_until=excluded.paused_until,reason=excluded.reason,updated_at=excluded.updated_at`)
      .bind(sid, t, Number(p.paused_until) || 0, String(p.reason || '').slice(0, 200), t).run();
    counts.paused_servers++;
  }
  for (const u of (Array.isArray(cfg.users) ? cfg.users.slice(0, 200) : [])) {
    const v = validateUserInput({ username: u?.username, role: u?.role, enabled: u?.enabled });
    if (v.error) { counts.skipped++; continue; }
    const res = await env.DB.prepare('INSERT OR IGNORE INTO users(id,username,role,password_hash,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
      .bind(String(u.id || crypto.randomUUID()).slice(0, 64), v.value.username, v.value.role, null, v.value.enabled, t, t).run();
    if (res?.meta?.changes) counts.users++; else counts.skipped++;
  }
  invalidateChannelCache(); invalidatePausedCache();
  return json({ ok: true, imported: counts, note: 'servers/settings: pakai admin action import_servers; channel terimpor disabled (secret tidak diekspor)' });
}

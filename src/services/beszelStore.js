// Beszel-style backend foundation (fork): per-server alert rules + history,
// notification channels, read-only API tokens, per-server pause, users/roles.
// Additive D1 tables only; existing single-admin login/passkey, WS
// hibernation and lifetime-history paths are untouched.
//
// Rows-read budget: every periodic query is index-served and bounded.
//  - alert evaluator cron: SELECT ... FROM alert_rules WHERE enabled=1
//    (idx_alert_rules_enabled) -> 0 rows when no rules configured.
//  - paused set / enabled channels: tiny tables, cached 60s per isolate.
//  - token verify: unique index on token_hash, only when a cfsm_ token
//    is presented.
export const ALERT_METRICS = ['cpu', 'ram', 'disk', 'network_in', 'network_out', 'network_total', 'offline', 'container', 'systemd', 'smart'];
export const CHANNEL_TYPES = ['telegram', 'webhook', 'email', 'whatsapp', 'discord', 'slack'];
export const USER_ROLES = ['admin', 'viewer'];

let tablesReady = null;
export function ensureBeszelTables(db) {
  if (!tablesReady) {
    tablesReady = db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS alert_rules (
        id TEXT PRIMARY KEY, server_id TEXT NOT NULL, name TEXT NOT NULL,
        metric TEXT NOT NULL, operator TEXT NOT NULL DEFAULT '>=',
        threshold REAL NOT NULL, duration_min INTEGER NOT NULL DEFAULT 0,
        repeat_min INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL DEFAULT 'ok', state_since INTEGER NOT NULL DEFAULT 0,
        last_value REAL, last_evaluated_at INTEGER NOT NULL DEFAULT 0,
        last_notified_at INTEGER NOT NULL DEFAULT 0,
        acked_at INTEGER NOT NULL DEFAULT 0, snoozed_until INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_alert_rules_enabled ON alert_rules(enabled, server_id)`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_alert_rules_server ON alert_rules(server_id, created_at)`),
      db.prepare(`CREATE TABLE IF NOT EXISTS alert_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, rule_id TEXT, server_id TEXT NOT NULL,
        metric TEXT NOT NULL, status TEXT NOT NULL, value REAL, threshold REAL,
        message TEXT DEFAULT '', started_at INTEGER NOT NULL, resolved_at INTEGER,
        acked_at INTEGER NOT NULL DEFAULT 0, snoozed_until INTEGER NOT NULL DEFAULT 0)`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_alert_events_started ON alert_events(started_at DESC)`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_alert_events_server ON alert_events(server_id, started_at DESC)`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_alert_events_rule ON alert_events(rule_id, started_at DESC)`),
      db.prepare(`CREATE TABLE IF NOT EXISTS notification_channels (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL,
        config TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_notification_channels_enabled ON notification_channels(enabled)`),
      db.prepare(`CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        prefix TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'read',
        expires_at INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, revoked_at INTEGER NOT NULL DEFAULT 0)`),
      db.prepare(`CREATE TABLE IF NOT EXISTS server_state (
        server_id TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0,
        paused_at INTEGER NOT NULL DEFAULT 0, paused_until INTEGER NOT NULL DEFAULT 0,
        reason TEXT DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0)`),
      db.prepare(`CREATE INDEX IF NOT EXISTS idx_server_state_paused ON server_state(paused)`),
      // Users/roles: wired into login (validateCredentials checks this
      // table first, legacy single-admin as fallback). checkAuth is
      // admin-only; viewer JWTs only pass checkViewerAuth read paths.
      db.prepare(`CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, role TEXT NOT NULL DEFAULT 'viewer',
        password_hash TEXT, enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
    ]).catch(err => { tablesReady = null; throw err; });
  }
  return tablesReady;
}
// Test hook: memoized DDL is per-isolate; tests use fresh in-memory DBs.
export function _resetBeszelTablesMemo() { tablesReady = null; pausedCache = { at: 0, set: null }; channelCache = { at: 0, rows: null }; }

// ---------- pause ----------
let pausedCache = { at: 0, set: null };
export function invalidatePausedCache() { pausedCache = { at: 0, set: null }; }
export async function getPausedServerIds(db, now = Date.now()) {
  if (pausedCache.set && now - pausedCache.at < 60000) return pausedCache.set;
  try {
    await ensureBeszelTables(db);
    const { results } = await db.prepare(
      'SELECT server_id, paused_until FROM server_state WHERE paused=1').all();
    const set = new Set(results
      .filter(r => !r.paused_until || r.paused_until > now)
      .map(r => String(r.server_id)));
    pausedCache = { at: now, set };
    return set;
  } catch { return pausedCache.set || new Set(); }
}
export async function isServerPaused(db, serverId, now = Date.now()) {
  return (await getPausedServerIds(db, now)).has(String(serverId));
}

// ---------- alert rules: validation + pure evaluation ----------
const clampInt = (v, lo, hi, dflt) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};
export function validateAlertRuleInput(d, { partial = false } = {}) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { error: 'body harus objek JSON' };
  const out = {};
  if (!partial || d.server_id !== undefined) {
    out.server_id = String(d.server_id || '').trim().slice(0, 64);
    if (!out.server_id) return { error: 'server_id wajib' };
  }
  if (!partial || d.metric !== undefined) {
    out.metric = String(d.metric || '').trim().toLowerCase();
    if (!ALERT_METRICS.includes(out.metric)) return { error: `metric harus salah satu: ${ALERT_METRICS.join(', ')}` };
  }
  if (!partial || d.threshold !== undefined) {
    out.threshold = Number(d.threshold);
    if (!Number.isFinite(out.threshold) || out.threshold < 0) return { error: 'threshold harus angka >= 0' };
    if (['cpu', 'ram', 'disk'].includes(out.metric || d.metric) && out.threshold > 100)
      return { error: 'threshold persen maksimal 100' };
  }
  if (d.operator !== undefined) {
    out.operator = String(d.operator);
    if (!['>', '>=', '<', '<='].includes(out.operator)) return { error: 'operator harus >, >=, <, <=' };
    if (['offline', 'container', 'systemd', 'smart'].includes(out.metric || d.metric) && !['>', '>='].includes(out.operator))
      return { error: 'metric status hanya mendukung > / >=' };
  } else if (!partial) out.operator = '>=';
  if (d.name !== undefined) out.name = String(d.name).trim().slice(0, 80);
  if (d.duration_min !== undefined) out.duration_min = clampInt(d.duration_min, 0, 1440, 0);
  else if (!partial) out.duration_min = 0;
  if (d.repeat_min !== undefined) out.repeat_min = clampInt(d.repeat_min, 0, 10080, 0);
  else if (!partial) out.repeat_min = 0;
  if (d.enabled !== undefined) out.enabled = d.enabled ? 1 : 0;
  else if (!partial) out.enabled = 1;
  return { value: out };
}

// Value of a metric from latest-metrics row + extras payload. null = no data
// (rule is not evaluated / does not recover on missing data).
export function metricValue(metric, latest, extras, now = Date.now()) {
  const pct = (used, total) => (Number(total) > 0 && Number.isFinite(Number(used)))
    ? (Number(used) / Number(total)) * 100 : null;
  switch (metric) {
    case 'cpu': return latest && Number.isFinite(Number(latest.cpu)) ? Number(latest.cpu) : null;
    case 'ram': return latest ? pct(latest.ram_used, latest.ram_total) : null;
    case 'disk': return latest ? pct(latest.disk_used, latest.disk_total) : null;
    case 'network_in': return latest ? (Number(latest.net_in_speed) || 0) * 8 / 1e6 : null;
    case 'network_out': return latest ? (Number(latest.net_out_speed) || 0) * 8 / 1e6 : null;
    case 'network_total': return latest ? ((Number(latest.net_in_speed) || 0) + (Number(latest.net_out_speed) || 0)) * 8 / 1e6 : null;
    // threshold = minutes without a report
    case 'offline': return latest?.timestamp ? Math.max(0, (now - Number(latest.timestamp)) / 60000) : null;
    case 'container': {
      const c = extras?.containers;
      if (!Array.isArray(c)) return null;
      return c.filter(x => x && (x.health === 'unhealthy' || (x.status && !String(x.status).startsWith('Up')))).length;
    }
    case 'systemd': return Array.isArray(extras?.systemd_failed) ? extras.systemd_failed.length : null;
    case 'smart': return Array.isArray(extras?.smart) ? extras.smart.filter(x => x && x.healthy === false).length : null;
    default: return null;
  }
}
export function compareValue(value, operator, threshold) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const v = Number(value), t = Number(threshold);
  return operator === '>' ? v > t : operator === '<' ? v < t : operator === '<=' ? v <= t : v >= t;
}
// Pure state transition. Returns {state, state_since, action}
// action: 'fire' | 'recover' | 'repeat' | null (notify-worthy transitions).
export function evaluateRuleState(rule, breached, now = Date.now()) {
  const state = rule.state || 'ok';
  const since = Number(rule.state_since) || 0;
  const durationMs = (Number(rule.duration_min) || 0) * 60000;
  if (breached === null) return { state, state_since: since, action: null };
  if (breached) {
    if (state === 'firing') {
      const repeatMs = (Number(rule.repeat_min) || 0) * 60000;
      const due = repeatMs > 0 && now - (Number(rule.last_notified_at) || 0) >= repeatMs;
      return { state, state_since: since, action: due ? 'repeat' : null };
    }
    if (state !== 'pending') {
      return durationMs <= 0
        ? { state: 'firing', state_since: now, action: 'fire' }
        : { state: 'pending', state_since: now, action: null };
    }
    return now - since >= durationMs
      ? { state: 'firing', state_since: since, action: 'fire' }
      : { state, state_since: since, action: null };
  }
  if (state === 'firing') return { state: 'ok', state_since: now, action: 'recover' };
  return { state: 'ok', state_since: state === 'ok' ? since : now, action: null };
}
export function ruleSnoozed(rule, now = Date.now()) {
  return Number(rule.snoozed_until) > now;
}

// ---------- notification channels ----------
const SECRET_KEYS = ['bot_token', 'url', 'secret', 'smtp_url', 'headers'];
export function validateChannelInput(d, { partial = false } = {}) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { error: 'body harus objek JSON' };
  const out = {};
  if (!partial || d.name !== undefined) {
    out.name = String(d.name || '').trim().slice(0, 80);
    if (!out.name) return { error: 'name wajib' };
  }
  if (!partial || d.type !== undefined) {
    out.type = String(d.type || '').trim().toLowerCase();
    if (!CHANNEL_TYPES.includes(out.type)) return { error: `type harus salah satu: ${CHANNEL_TYPES.join(', ')}` };
  }
  if (d.enabled !== undefined) out.enabled = d.enabled ? 1 : 0;
  else if (!partial) out.enabled = 1;
  if (d.config !== undefined || !partial) {
    const c = (d.config && typeof d.config === 'object' && !Array.isArray(d.config)) ? d.config : {};
    const cfg = {};
    for (const k of ['bot_token', 'chat_id', 'url', 'secret', 'smtp_url', 'method', 'format', 'headers', 'body'])
      if (c[k] !== undefined) cfg[k] = String(c[k]).slice(0, 2000);
    out.config = cfg;
  }
  return { value: out };
}
// Required secret/config presence per type (checked on merged config).
export function channelConfigComplete(type, cfg = {}) {
  if (type === 'telegram') return Boolean(cfg.bot_token && cfg.chat_id);
  if (type === 'webhook' || type === 'discord' || type === 'slack') return /^https?:\/\//.test(cfg.url || '');
  if (type === 'email') return /^smtps?:\/\//.test(cfg.smtp_url || '');
  if (type === 'whatsapp') return /^https?:\/\//.test(cfg.url || '') && Boolean(cfg.secret);
  return false;
}
// Public view: never leaks tokens/URLs/secrets.
export function publicChannel(row) {
  let cfg = {};
  try { cfg = JSON.parse(row.config || '{}'); } catch { /* empty */ }
  return {
    id: row.id, name: row.name, type: row.type, enabled: Boolean(row.enabled),
    configured: channelConfigComplete(row.type, cfg),
    has_secret: SECRET_KEYS.some(k => Boolean(cfg[k])),
    chat_id: cfg.chat_id ? `…${String(cfg.chat_id).slice(-4)}` : undefined,
    method: cfg.method || undefined, format: cfg.format || undefined,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}
// Translate a channel into the settings shape sendNotification() already
// understands (telegram/smtp/webhook dispatch lives there).
export function channelToSettings(row, base = {}) {
  let cfg = {};
  try { cfg = JSON.parse(row.config || '{}'); } catch { /* empty */ }
  const s = { ...base, notification_webhook_enabled: 'false', tg_bot_token: '', tg_chat_id: '' };
  if (row.type === 'telegram') { s.tg_bot_token = cfg.bot_token || ''; s.tg_chat_id = cfg.chat_id || ''; }
  else if (row.type === 'email') { s.tg_bot_token = cfg.smtp_url || ''; }
  else if (row.type === 'webhook' || row.type === 'discord' || row.type === 'slack') {
    s.notification_webhook_enabled = 'true';
    s.notification_webhook_url = cfg.url || '';
    s.notification_webhook_method = cfg.method || 'POST';
    s.notification_webhook_format = cfg.format || 'json';
    if (cfg.headers) s.notification_webhook_headers = cfg.headers;
    // Discord/Slack incoming-webhook payload presets; custom body wins.
    s.notification_webhook_body = cfg.body
      || (row.type === 'discord' ? '{"content":"{{message}}"}'
        : row.type === 'slack' ? '{"text":"{{message}}"}' : s.notification_webhook_body);
  }
  return s; // whatsapp handled by direct fetch in the sender (not settings-shaped)
}
let channelCache = { at: 0, rows: null };
export function invalidateChannelCache() { channelCache = { at: 0, rows: null }; }
export async function getEnabledChannels(db, now = Date.now()) {
  if (channelCache.rows && now - channelCache.at < 60000) return channelCache.rows;
  try {
    await ensureBeszelTables(db);
    const { results } = await db.prepare(
      'SELECT id,name,type,config,enabled,created_at,updated_at FROM notification_channels WHERE enabled=1').all();
    channelCache = { at: now, rows: results };
    return results;
  } catch { return channelCache.rows || []; }
}

// ---------- API tokens (read-only) ----------
export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
export function generateApiToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const body = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  return `cfsm_${body}`;
}
export function extractApiToken(request) {
  const h = request?.headers?.get('X-API-Token') || '';
  if (h.trim()) return h.trim();
  const auth = request?.headers?.get('Authorization') || '';
  const m = auth.trim().match(/^Bearer\s+(cfsm_\S+)$/);
  return m ? m[1] : '';
}
// Returns token row (read scope) or null. One indexed lookup, only when a
// cfsm_ token is presented; last_used_at written at most hourly per token.
export async function verifyApiToken(request, db, now = Date.now()) {
  return verifyApiTokenValue(extractApiToken(request), db, now);
}
// Same check for a raw token value (WebSocket ?api_token=cfsm_...).
export async function verifyApiTokenValue(token, db, now = Date.now()) {
  if (!token || !String(token).startsWith('cfsm_') || String(token).length < 20) return null;
  token = String(token);
  try {
    await ensureBeszelTables(db);
    const row = await db.prepare(
      'SELECT id,name,scope,expires_at,last_used_at,revoked_at FROM api_tokens WHERE token_hash=?')
      .bind(await sha256Hex(token)).first();
    if (!row || row.revoked_at) return null;
    if (row.expires_at && row.expires_at <= now) return null;
    if (now - (row.last_used_at || 0) > 3600000) {
      await db.prepare('UPDATE api_tokens SET last_used_at=? WHERE id=?').bind(now, row.id).run().catch(() => {});
    }
    return row;
  } catch { return null; }
}
export function publicToken(row) {
  return {
    id: row.id, name: row.name, prefix: row.prefix, scope: row.scope,
    expires_at: row.expires_at || null, last_used_at: row.last_used_at || null,
    created_at: row.created_at, revoked: Boolean(row.revoked_at),
  };
}

// ---------- users ----------
export function validateUserInput(d, { partial = false } = {}) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { error: 'body harus objek JSON' };
  const out = {};
  if (!partial || d.username !== undefined) {
    out.username = String(d.username || '').trim().toLowerCase().slice(0, 64);
    if (!/^[a-z0-9._-]{3,64}$/.test(out.username)) return { error: 'username 3-64 char [a-z0-9._-]' };
  }
  if (d.role !== undefined) {
    out.role = String(d.role).toLowerCase();
    if (!USER_ROLES.includes(out.role)) return { error: 'role harus admin/viewer' };
  } else if (!partial) out.role = 'viewer';
  if (d.enabled !== undefined) out.enabled = d.enabled ? 1 : 0;
  else if (!partial) out.enabled = 1;
  if (d.password !== undefined) {
    if (String(d.password).length < 8) return { error: 'password minimal 8 char' };
    out.password = String(d.password);
  }
  return { value: out };
}
export function publicUser(row) {
  return {
    id: row.id, username: row.username, role: row.role, enabled: Boolean(row.enabled),
    has_password: Boolean(row.password_hash), login_enabled: Boolean(row.password_hash && row.enabled),
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

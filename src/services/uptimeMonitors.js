// Uptime-Kuma-style monitor checks that are feasible in a Cloudflare
// Worker: HTTP(S) with method/headers/body/expected status codes/
// keyword (normal + inverted)/JSON path, TCP port connect via
// cloudflare:sockets, DNS via DNS-over-HTTPS, and push/heartbeat
// (handled by the caller: overdue detection). Not feasible here and
// deliberately not faked: ICMP ping, MQTT, Steam/game servers, direct
// database queries, Docker-from-outside, ignoring TLS errors (Worker
// fetch always verifies certificates).

export const MONITOR_TYPES = ['http', 'tcp', 'dns', 'push'];
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'HEAD', 'DELETE', 'OPTIONS'];
const DNS_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SOA', 'SRV', 'CAA', 'PTR'];
const strCap = (v, n) => String(v ?? '').slice(0, n);

export function parseMonitorConfig(raw) {
  let c = {};
  try { c = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}); } catch { c = {}; }
  if (!c || typeof c !== 'object' || Array.isArray(c)) c = {};
  return c;
}

// Validate + sanitize monitor input. Returns {value} or {error}.
export function validateMonitorInput(d, existing = null) {
  const type = String(d.type ?? existing?.type ?? 'http').toLowerCase();
  if (!MONITOR_TYPES.includes(type)) return { error: `type harus salah satu: ${MONITOR_TYPES.join(', ')}` };
  const name = strCap(d.name ?? existing?.name ?? '', 80).trim();
  if (!name) return { error: 'name wajib' };
  let url = strCap(d.url ?? d.target ?? existing?.url ?? '', 500).trim();
  const cfgIn = { ...parseMonitorConfig(existing?.config), ...(d.config && typeof d.config === 'object' ? d.config : {}) };
  // Flat convenience fields fold into config.
  for (const k of ['method', 'headers', 'body', 'expected_status', 'keyword_invert',
    'json_path', 'json_expected', 'dns_type', 'dns_expected', 'port'])
    if (d[k] !== undefined) cfgIn[k] = d[k];

  if (type === 'http') {
    if (!/^https?:\/\//.test(url)) return { error: 'url http(s) wajib untuk monitor http' };
    try { new URL(url); } catch { return { error: 'url tidak valid' }; }
  } else if (type === 'tcp') {
    // Accept host, host:port, or tcp://host:port; port may be in config.
    url = url.replace(/^tcp:\/\//i, '').replace(/\/.*$/, '');
    const m = url.match(/^(.+):(\d{1,5})$/);
    if (m) { cfgIn.port = Number(m[2]); url = m[1]; }
    if (!url || /\s/.test(url)) return { error: 'host wajib untuk monitor tcp' };
    const port = Number(cfgIn.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'port tcp wajib (1-65535)' };
    cfgIn.port = port;
  } else if (type === 'dns') {
    url = url.replace(/^dns:\/\//i, '').replace(/\/.*$/, '').trim();
    if (!/^[a-z0-9_.-]+$/i.test(url)) return { error: 'hostname wajib untuk monitor dns' };
    cfgIn.dns_type = DNS_TYPES.includes(String(cfgIn.dns_type || 'A').toUpperCase())
      ? String(cfgIn.dns_type || 'A').toUpperCase() : 'A';
  } else { // push: no outbound target
    url = url || 'push';
  }

  const headers = {};
  if (cfgIn.headers && typeof cfgIn.headers === 'object' && !Array.isArray(cfgIn.headers)) {
    for (const [k, v] of Object.entries(cfgIn.headers).slice(0, 16)) {
      const key = strCap(k, 64).trim();
      if (key && !/^(host|content-length)$/i.test(key)) headers[key] = strCap(v, 500);
    }
  }
  const config = {
    method: HTTP_METHODS.includes(String(cfgIn.method || 'GET').toUpperCase())
      ? String(cfgIn.method || 'GET').toUpperCase() : 'GET',
    headers,
    body: strCap(cfgIn.body, 4096),
    expected_status: strCap(cfgIn.expected_status, 120),
    keyword_invert: Boolean(cfgIn.keyword_invert),
    json_path: strCap(cfgIn.json_path, 200).trim(),
    json_expected: cfgIn.json_expected === undefined ? '' : strCap(cfgIn.json_expected, 500),
    dns_type: cfgIn.dns_type || 'A',
    dns_expected: strCap(cfgIn.dns_expected, 300).trim(),
    port: Number(cfgIn.port) || 0,
    cert_warn_days: Math.min(90, Math.max(1, Number(cfgIn.cert_warn_days) || 14)),
  };
  if (config.expected_status && !parseExpectedStatus(config.expected_status))
    return { error: 'expected_status tidak valid (contoh: 200, 200-299, 200,301)' };

  const tags = [...new Set(strCap(d.tags ?? existing?.tags ?? '', 300)
    .split(',').map(s => s.trim().slice(0, 32)).filter(Boolean))].slice(0, 16).join(',');
  return {
    value: {
      name, url, type, config,
      keyword: strCap(d.keyword ?? existing?.keyword ?? '', 200),
      interval_min: Math.min(1440, Math.max(1, Math.round(Number(d.interval_min ?? existing?.interval_min) || 5))),
      retries: Math.min(10, Math.max(0, Math.round(Number(d.retries ?? existing?.retries) || 0))),
      timeout_s: Math.min(60, Math.max(1, Math.round(Number(d.timeout_s ?? existing?.timeout_s) || 15))),
      tags,
      group_name: strCap(d.group_name ?? d.group ?? existing?.group_name ?? '', 64).trim(),
      enabled: d.enabled !== undefined ? (d.enabled ? 1 : 0)
        : (existing ? (existing.enabled ? 1 : 0) : 1),
    },
  };
}

// "200" | "200-299" | "200,301,404" -> predicate, or null when invalid.
export function parseExpectedStatus(spec) {
  const s = String(spec || '').trim();
  if (!s) return null;
  const ranges = [];
  for (const part of s.split(',')) {
    const m = part.trim().match(/^(\d{3})(?:-(\d{3}))?$/);
    if (!m) return null;
    const lo = Number(m[1]), hi = m[2] ? Number(m[2]) : lo;
    if (lo < 100 || hi > 599 || hi < lo) return null;
    ranges.push([lo, hi]);
  }
  return code => ranges.some(([lo, hi]) => code >= lo && code <= hi);
}

// Tiny JSON path: $.a.b[0].c / a.b.0.c
export function jsonPathGet(obj, path) {
  const parts = String(path || '').replace(/^\$\.?/, '')
    .replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

async function checkHttp(m, cfg) {
  const timeout = (m.timeout_s || 15) * 1000;
  const init = {
    method: cfg.method || 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout),
    headers: { 'User-Agent': 'CF-Monitor/status-check', ...(cfg.headers || {}) },
  };
  if (cfg.body && !['GET', 'HEAD'].includes(init.method)) init.body = cfg.body;
  const res = await fetch(m.url, init);
  const expected = parseExpectedStatus(cfg.expected_status);
  let ok = expected ? expected(res.status) : (res.status >= 200 && res.status < 400);
  let error = ok ? '' : `HTTP ${res.status}`;
  const needBody = ok && (m.keyword || cfg.json_path);
  if (needBody) {
    const body = (await res.text()).slice(0, 512 * 1024);
    if (m.keyword) {
      const found = body.includes(m.keyword);
      ok = cfg.keyword_invert ? !found : found;
      if (!ok) error = cfg.keyword_invert ? 'keyword terlarang ditemukan' : 'keyword tidak ditemukan';
    }
    if (ok && cfg.json_path) {
      let parsed;
      try { parsed = JSON.parse(body); } catch { ok = false; error = 'respons bukan JSON'; }
      if (ok) {
        const value = jsonPathGet(parsed, cfg.json_path);
        if (value === undefined) { ok = false; error = `JSON path ${cfg.json_path} tidak ada`; }
        else if (cfg.json_expected !== '' && String(value) !== String(cfg.json_expected)) {
          ok = false; error = `JSON ${cfg.json_path}=${String(value).slice(0, 80)} (harap ${cfg.json_expected})`;
        }
      }
    }
  } else {
    try { await res.body?.cancel(); } catch { /* ignore */ }
  }
  return { ok, error };
}

async function checkTcp(m, cfg) {
  const port = Number(cfg.port);
  let connect;
  try {
    ({ connect } = await import('cloudflare:sockets'));
  } catch {
    return { ok: false, error: 'TCP tidak tersedia di runtime ini' };
  }
  const socket = connect({ hostname: m.url, port }, { secureTransport: 'off' });
  const timeout = (m.timeout_s || 15) * 1000;
  try {
    await Promise.race([
      socket.opened,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeout)),
    ]);
    return { ok: true, error: '' };
  } catch (e) {
    return { ok: false, error: `TCP ${m.url}:${port} ${String(e.message || e).slice(0, 120)}` };
  } finally {
    try { await socket.close(); } catch { /* ignore */ }
  }
}

async function checkDns(m, cfg) {
  const type = cfg.dns_type || 'A';
  const doh = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(m.url)}&type=${type}`;
  const res = await fetch(doh, {
    headers: { accept: 'application/dns-json', 'User-Agent': 'CF-Monitor/status-check' },
    signal: AbortSignal.timeout((m.timeout_s || 15) * 1000),
  });
  if (!res.ok) return { ok: false, error: `DoH HTTP ${res.status}` };
  const data = await res.json().catch(() => null);
  const answers = (data?.Answer || []).map(a => String(a.data || ''));
  if (data?.Status !== 0) return { ok: false, error: `DNS status ${data?.Status ?? '?'}` };
  if (!answers.length) return { ok: false, error: `tidak ada record ${type} untuk ${m.url}` };
  if (cfg.dns_expected && !answers.some(a => a.includes(cfg.dns_expected)))
    return { ok: false, error: `DNS ${type} = ${answers.join(', ').slice(0, 120)} (harap mengandung ${cfg.dns_expected})` };
  return { ok: true, error: '' };
}

// Returns {ok, error, latency}. Push monitors are evaluated by the
// caller from last heartbeat time, not here.
export async function checkMonitor(m) {
  const cfg = parseMonitorConfig(m.config);
  const t0 = Date.now();
  try {
    const r = m.type === 'tcp' ? await checkTcp(m, cfg)
      : m.type === 'dns' ? await checkDns(m, cfg)
      : await checkHttp(m, cfg);
    return { ...r, latency: Date.now() - t0 };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 200), latency: Date.now() - t0 };
  }
}

// Certificate expiry via crt.sh (Worker fetch cannot read the peer
// certificate). Returns epoch ms of the latest not_after for the exact
// hostname, or null. Called at most daily per monitor by the caller.
export async function fetchCertExpiry(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host)) return null;
  const res = await fetch(`https://crt.sh/?q=${encodeURIComponent(host)}&output=json`, {
    headers: { 'User-Agent': 'CF-Monitor/cert-check' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return null;
  const rows = await res.json().catch(() => null);
  if (!Array.isArray(rows)) return null;
  let latest = null;
  for (const r of rows.slice(0, 500)) {
    const names = String(r.name_value || '').split('\n').map(s => s.trim().toLowerCase());
    if (!names.includes(host)) continue;
    const notAfter = Date.parse(r.not_after);
    const notBefore = Date.parse(r.not_before);
    if (Number.isNaN(notAfter)) continue;
    if (!Number.isNaN(notBefore) && notBefore > Date.now()) continue;
    if (latest == null || notAfter > latest) latest = notAfter;
  }
  return latest;
}

export function certWarnThreshold(daysLeft, warnDays) {
  if (daysLeft == null) return null;
  for (const t of [1, 3, 7, 14, 30]) if (daysLeft <= t && t <= Math.max(warnDays, 1)) return t;
  return daysLeft <= warnDays ? warnDays : null;
}

// Message template: {name} {status} {url} {error} {latency} {type}
export function renderMonitorMessage(template, vars) {
  const fallback = vars.status === 'down'
    ? `🔴 ${vars.name} DOWN (${vars.url}) — ${vars.error}`
    : vars.status === 'up'
      ? `🟢 ${vars.name} pulih (${vars.url}), latency ${vars.latency}ms`
      : `⚠️ ${vars.name}: ${vars.error}`;
  if (!template || !String(template).trim()) return fallback;
  return String(template).replace(/\{(name|status|url|error|latency|type)\}/g,
    (_, k) => String(vars[k] ?? ''));
}

export function uptimePct(ok, total) {
  return total ? Math.round(10000 * (ok || 0) / total) / 100 : null;
}

// Home history service client (cf-history on the home server).
// Heavy detail history lives at home; D1 keeps dashboard/status state,
// latest snapshots and permanent hourly/daily aggregates only.
// Contract (home service):
//   env HISTORY_URL (default https://cf-history.mahdiwafy.my.id)
//   env HISTORY_SECRET, sent as X-History-Secret
//   POST /ingest/metrics {server_id, ts, metrics:{field:number}}
//   POST /ingest/check   {monitor_id, ts, ok, latency_ms, error}
//   POST /ingest/power   {server_id, ts, power_w, voltage_v, current_ma,
//                         switch_on, online}   (added by Worker side)
//   GET  /history/metrics?server_id=&from=&to=&max_points=
//   GET  /history/containers?server_id=&hours=
//   GET  /history/power?server_id=&hours=
//   GET  /history/checks?monitor_id=&hours=
//   GET  /history/smart?server_id=
//   GET  /aggregate/metrics-hourly?from=&to=
//   GET  /health
export const DEFAULT_HISTORY_URL = 'https://cf-history.mahdiwafy.my.id';
export const HISTORY_TIMEOUT_MS = 3000;

export function historyBaseUrl(env) {
  const raw = String(env?.HISTORY_URL || '').trim().replace(/\/+$/, '');
  return raw || DEFAULT_HISTORY_URL;
}

export function historyConfigured(env) {
  return Boolean(String(env?.HISTORY_SECRET || '').trim());
}

export async function fetchHistory(env, path, {
  method = 'GET', body = undefined, timeoutMs = HISTORY_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!historyConfigured(env)) throw new Error('HISTORY_SECRET not configured');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${historyBaseUrl(env)}${path}`, {
      method,
      headers: {
        'X-History-Secret': String(env.HISTORY_SECRET),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`history home HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Fire-and-forget ingest: never fails the caller (agent ack / cron).
// Uses ctx.waitUntil when available so the Worker stays alive for it.
export function forwardHistory(env, path, payload, ctx = null) {
  if (!historyConfigured(env)) return Promise.resolve(false);
  const promise = fetchHistory(env, path, { method: 'POST', body: payload })
    .then(() => true)
    .catch(e => {
      console.warn('[history-home] forward failed', path, e?.message || e);
      return false;
    });
  if (ctx && typeof ctx.waitUntil === 'function') {
    try { ctx.waitUntil(promise); } catch { /* already running */ }
  }
  return promise;
}

export const historyQuery = params => '?' + new URLSearchParams(
  Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [k, String(v)])
).toString();

// Migration export of legacy raw history so the home history service can
// import it in bounded chunks. Auth: API_SECRET (Bearer or X-API-Secret).
// GET /api/history/export?kind=metrics|container|power|checks|smart
//     &from=<ms>&to=<ms>&limit=<1..1000>&cursor=<ts>:<rowid>
//     [&table=metrics_history|metrics_history_old]   (kind=metrics only)
// -> {kind, table, from, to, rows:[{...,_rowid}], next_cursor}
// Follow next_cursor until it is null. Rows are ordered by (ts, rowid).
const KINDS = {
  metrics: { table: 'metrics_history', tsCol: 'timestamp', tables: ['metrics_history', 'metrics_history_old'] },
  container: { table: 'container_history', tsCol: 'ts' },
  power: { table: 'power_history', tsCol: 'ts' },
  checks: { table: 'service_checks', tsCol: 'ts' },
  smart: { table: 'smart_history', tsCol: 'ts' },
};
export const HISTORY_EXPORT_MAX_LIMIT = 1000;
const MAX_RANGE_MS = 366 * 86400000;

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
});

export async function handleHistoryExport(request, env) {
  const bearer = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const headerSecret = request.headers.get('X-API-Secret') || '';
  if (!env.API_SECRET || (bearer !== env.API_SECRET && headerSecret !== env.API_SECRET)) {
    return json({ error: 'unauthorized' }, 401);
  }
  const url = new URL(request.url);
  const kind = url.searchParams.get('kind') || '';
  const spec = KINDS[kind];
  if (!spec) return json({ error: `kind harus salah satu: ${Object.keys(KINDS).join(', ')}` }, 400);
  const table = url.searchParams.get('table') || spec.table;
  if (spec.tables ? !spec.tables.includes(table) : table !== spec.table) {
    return json({ error: 'table tidak valid untuk kind ini' }, 400);
  }
  const from = Number(url.searchParams.get('from'));
  const to = Number(url.searchParams.get('to'));
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from) {
    return json({ error: 'from/to (ms) wajib, to>from' }, 400);
  }
  if (to - from > MAX_RANGE_MS) return json({ error: 'rentang maks 366 hari per permintaan' }, 400);
  const limit = Math.min(HISTORY_EXPORT_MAX_LIMIT,
    Math.max(1, Math.round(Number(url.searchParams.get('limit')) || 500)));
  let cursorTs = null, cursorRowid = null;
  const cursor = url.searchParams.get('cursor') || '';
  if (cursor) {
    const match = cursor.match(/^(\d+):(\d+)$/);
    if (!match) return json({ error: 'cursor tidak valid' }, 400);
    cursorTs = Number(match[1]); cursorRowid = Number(match[2]);
  }
  const exists = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?").bind(table).first()
    .catch(() => null);
  if (!exists) return json({ kind, table, from, to, rows: [], next_cursor: null });
  const cursorClause = cursorTs === null ? ''
    : `AND (${spec.tsCol} > ? OR (${spec.tsCol} = ? AND rowid > ?))`;
  const binds = [from, to];
  if (cursorTs !== null) binds.push(cursorTs, cursorTs, cursorRowid);
  binds.push(limit);
  const { results } = await env.DB.prepare(
    `SELECT rowid AS _rowid, * FROM ${table}
     WHERE ${spec.tsCol} >= ? AND ${spec.tsCol} < ? ${cursorClause}
     ORDER BY ${spec.tsCol} ASC, rowid ASC LIMIT ?`).bind(...binds).all();
  const rows = results || [];
  const last = rows[rows.length - 1];
  const nextCursor = rows.length === limit && last
    ? `${last[spec.tsCol]}:${last._rowid}` : null;
  return json({ kind, table, from, to, rows, next_cursor: nextCursor });
}

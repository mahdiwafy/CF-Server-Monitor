// Beszel UI binding: pure helpers + wiring (route/navbar/endpoints/sections).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  ALERT_METRICS, metricMeta, operatorsFor, CHANNEL_TYPES, channelTypeMeta,
  sortSystemdServices, fmtRate, fmtMb, isFuture,
} from '../src/frontend/utils/beszel.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('alert metrics match backend list, status metrics restrict operators', () => {
  assert.deepEqual(ALERT_METRICS.map((m) => m.value), [
    'cpu', 'ram', 'disk', 'network_in', 'network_out', 'network_total',
    'offline', 'container', 'systemd', 'smart',
  ]);
  assert.equal(metricMeta('cpu').unit, '%');
  assert.equal(metricMeta('offline').unit, 'menit');
  assert.deepEqual(operatorsFor('systemd'), ['>', '>=']);
  assert.deepEqual(operatorsFor('cpu'), ['>', '>=', '<', '<=']);
});

test('channel types expose secret fields, never prefilled from API', () => {
  assert.deepEqual(CHANNEL_TYPES.map((t) => t.value),
    ['telegram', 'webhook', 'email', 'whatsapp']);
  const tg = channelTypeMeta('telegram').fields;
  assert.equal(tg.find((f) => f.key === 'bot_token').secret, true);
  assert.equal(channelTypeMeta('nope').value, 'telegram');
  const panel = read('src/frontend/views/admin/components/BeszelSettingsPanel.vue');
  // Edit form starts with empty config (API never returns secrets).
  assert.match(panel, /config: \{\}/);
  assert.match(panel, /kosong = tetap/);
  assert.doesNotMatch(panel, /\bc\.config\b|\bchannel\.config\b/);
});

test('systemd sort: failed first, then heaviest memory', () => {
  const sorted = sortSystemdServices([
    { name: 'a', state: 'active', mem_mb: 900 },
    { name: 'b', state: 'failed', mem_mb: 10 },
    { name: 'c', state: 'active', mem_mb: 100 },
    null, {},
  ]);
  assert.deepEqual(sorted.map((u) => u.name), ['b', 'a', 'c']);
  assert.deepEqual(sortSystemdServices(null), []);
});

test('rate/mb/future formatting', () => {
  assert.equal(fmtRate(500), '500 B/s');
  assert.equal(fmtRate(2_500_000), '2.5 MB/s');
  assert.equal(fmtRate(null), '-');
  assert.equal(fmtMb(512), '512 MB');
  assert.equal(fmtMb(2048), '2.0 GB');
  assert.equal(isFuture(Date.now() + 1000), true);
  assert.equal(isFuture(Date.now() - 1000), false);
  assert.equal(isFuture(null), false);
});

test('alerts route, navbar, palette, admin tab are wired', () => {
  assert.match(read('src/frontend/router/index.js'), /path: '\/alerts'/);
  assert.match(read('src/frontend/components/TerminalHeader.vue'), /to="\/alerts"/);
  assert.match(read('src/frontend/components/CommandPalette.vue'), /to: '\/alerts'/);
  const admin = read('src/frontend/views/admin/index.vue');
  assert.match(admin, /BeszelSettingsPanel/);
  assert.match(admin, /activeTab === 'beszel'/);
});

test('UI calls the beszel backend endpoints with 401 handling', () => {
  const util = read('src/frontend/utils/beszel.js');
  for (const ep of [
    '/api/alerts/rules', '/api/alerts/events', '/api/notification-channels',
    '/api/api-tokens', '/api/servers/paused', '/pause', '/resume',
    '/api/users', '/api/admin/export', '/api/admin/import',
    '/ack', '/snooze', '/test',
  ]) assert.ok(util.includes(ep), `missing ${ep}`);
  assert.match(util, /autoRedirect: false/);
  const alerts = read('src/frontend/views/Alerts.vue');
  assert.match(alerts, /unauthorized/);
  assert.match(alerts, /Login admin/);
  const panel = read('src/frontend/views/admin/components/BeszelSettingsPanel.vue');
  assert.match(panel, /login multi-user belum aktif/);
  assert.match(panel, /hanya ditampilkan sekali/);
});

test('server detail shows new collector fields in matching tabs', () => {
  const extras = read('src/frontend/components/ServerExtras.vue');
  for (const key of [
    'systemd_services', 'systemd_summary', 'gpus', 'interfaces_detail',
    'disk_io', 'zfs_pools', 'proxmox',
  ]) assert.ok(extras.includes(key), `missing ${key}`);
  const detail = read('src/frontend/views/ServerDetail.vue');
  assert.match(detail, /overview: \['gpu', 'diskio', 'zfs', 'proxmox'\]/);
  assert.match(detail, /processes: \['processes', 'systemd'\]/);
  assert.match(detail, /network: \['connections', 'interfaces', 'system'\]/);
});

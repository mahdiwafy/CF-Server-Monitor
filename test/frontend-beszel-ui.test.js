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




// Tuya smart-plug power collector, running in the Worker cron.
// Monitor-only: reads plug status, never toggles it. Silent no-op when
// TUYA_API_KEY secret is not set, so deploys stay safe without it.
import { ensureExtrasTables, recordPower } from '../handlers/extras.js';

const HOST = 'https://openapi.tuyaus.com'; // region az (Western America)
const SERVER_ID = '64cb2159-dbbd-44c0-b11a-3f66e6b0f3e4'; // home server
const DEVICE_NAME = 'server';

async function tuyaGet(env, path) {
  const resp = await fetch(`${HOST}${path}`, {
    headers: { Authorization: `Bearer ${env.TUYA_API_KEY}` },
  });
  if (!resp.ok) throw new Error(`tuya ${resp.status}`);
  const out = await resp.json();
  if (!out?.success) throw new Error('tuya request failed');
  return out.result;
}

export function powerFromDetail(result, fallbackName = DEVICE_NAME) {
  const props = result?.properties || {};
  const scaled = (key, div) => (props[key] == null ? null : Math.round((Number(props[key]) / div) * 10) / 10);
  return {
    power_w: scaled('cur_power', 10),
    voltage_v: scaled('cur_voltage', 10),
    current_ma: props.cur_current ?? null,
    switch_on: props.switch_1 ?? null,
    online: result?.online ?? null,
    relay_status: props.relay_status || '',
    plug_name: result?.name || fallbackName,
    source: 'tuya-worker',
  };
}

export async function collectTuyaPower(env) {
  if (!env.TUYA_API_KEY) return null; // secret not configured yet
  const listed = await tuyaGet(env, '/v1.0/end-user/devices/all');
  const devices = Array.isArray(listed) ? listed : listed?.devices || [];
  const dev = devices.find(d => (d.name || '').toLowerCase() === DEVICE_NAME)
    || devices.find(d => (d.name || '').toLowerCase().includes(DEVICE_NAME));
  if (!dev?.device_id) throw new Error('tuya device not found');
  const detail = await tuyaGet(env, `/v1.0/end-user/devices/${encodeURIComponent(dev.device_id)}/detail`);
  await ensureExtrasTables(env.DB);
  return recordPower(env.DB, SERVER_ID, powerFromDetail(detail, dev.name));
}

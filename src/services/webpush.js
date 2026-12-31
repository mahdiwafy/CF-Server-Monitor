// Web Push (RFC 8030/8291/8292) sender for alert notifications.
// VAPID public key is public by design; the private key lives only in the
// Worker secret VAPID_PRIVATE_KEY (set from GitHub secret at deploy time).
export const VAPID_PUBLIC_KEY = 'BMlGEC9_MH9q6kvd28jPBcSkR4up32fjFCDgKgQlOfaQ1CWbWZN6hR3gj8BDjklKA6NC-ZzSMmkYKfk8Hma_T-U';
const VAPID_SUBJECT = 'mailto:wafy.081107@gmail.com';

const b64uToBytes = (s) => {
  const b64 = String(s).replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(String(s).length / 4) * 4, '=');
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const bytesToB64u = (bytes) => {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const concat = (...arrays) => {
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let off = 0;
  for (const a of arrays) { out.set(a, off); off += a.length; }
  return out;
};
const te = new TextEncoder();

let tableReady = null;
export function ensurePushTable(db) {
  if (!tableReady) {
    tableReady = db.prepare(`CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen INTEGER NOT NULL
    )`).run().catch((err) => { tableReady = null; throw err; });
  }
  return tableReady;
}

export async function savePushSubscription(db, sub) {
  await ensurePushTable(db);
  const now = Date.now();
  await db.prepare(`INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at, last_seen)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, last_seen = excluded.last_seen`)
    .bind(sub.endpoint, sub.keys.p256dh, sub.keys.auth, now, now).run();
}

export async function deletePushSubscription(db, endpoint) {
  await ensurePushTable(db);
  await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(endpoint).run();
}

export async function countPushSubscriptions(db) {
  await ensurePushTable(db);
  const row = await db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').first();
  return Number(row?.n || 0);
}

async function vapidJwt(env, audience) {
  const priv = env?.VAPID_PRIVATE_KEY;
  if (!priv) throw new Error('VAPID_PRIVATE_KEY secret not configured');
  const pub = b64uToBytes(VAPID_PUBLIC_KEY);
  const key = await crypto.subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256',
    x: bytesToB64u(pub.slice(1, 33)), y: bytesToB64u(pub.slice(33, 65)),
    d: priv,
  }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const header = bytesToB64u(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = bytesToB64u(te.encode(JSON.stringify({
    aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT,
  })));
  const unsigned = `${header}.${payload}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(unsigned));
  return `${unsigned}.${bytesToB64u(sig)}`;
}

// RFC 8291 aes128gcm payload encryption for one subscription.
export async function encryptPayload(sub, plaintext) {
  const uaPublic = b64uToBytes(sub.p256dh);
  const authSecret = b64uToBytes(sub.auth);
  const asKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));
  const salt = crypto.getRandomValues(new Uint8Array(16));

  const hkdf = async (ikm, saltBytes, info, length) => {
    const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: saltBytes, info }, key, length * 8));
  };
  const keyInfo = concat(te.encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = await hkdf(ecdhSecret, authSecret, keyInfo, 32);
  const cek = await hkdf(ikm, salt, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, salt, te.encode('Content-Encoding: nonce\0'), 12);
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  // Single record: plaintext + 0x02 delimiter (last record padding).
  const padded = concat(te.encode(plaintext), new Uint8Array([2]));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, padded));
  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  const header = concat(salt, rs, new Uint8Array([asPublic.length]), asPublic);
  return concat(header, ciphertext);
}

export async function sendWebPush(env, db, { title, body, url = '/', tag = 'cfsm-alert' }) {
  if (!env?.VAPID_PRIVATE_KEY || !db) return { sent: 0, skipped: true };
  await ensurePushTable(db);
  const { results } = await db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions').all();
  if (!results.length) return { sent: 0 };
  const payload = JSON.stringify({ title, body, url, tag });
  let sent = 0;
  const errors = [];
  for (const sub of results) {
    try {
      const audience = new URL(sub.endpoint).origin;
      const jwt = await vapidJwt(env, audience);
      const encrypted = await encryptPayload(sub, payload);
      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `vapid t=${jwt}, k=${VAPID_PUBLIC_KEY}`,
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: '86400',
          Urgency: 'high',
        },
        body: encrypted,
      });
      if (res.status === 404 || res.status === 410) {
        await deletePushSubscription(db, sub.endpoint).catch(() => {});
        errors.push(`expired subscription removed (${res.status})`);
      } else if (res.ok || res.status === 201) {
        sent++;
      } else {
        errors.push(`push HTTP ${res.status}`);
      }
    } catch (e) {
      errors.push(String(e?.message || e).slice(0, 160));
    }
  }
  return { sent, errors };
}

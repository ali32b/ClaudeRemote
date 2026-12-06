import crypto from 'node:crypto';

/**
 * Transport security for connections that leave the LAN (the Cloudflare
 * tunnel). The pairing token doubles as a pre-shared key:
 *
 *   authKey = HKDF-SHA256(token, salt="claude-remote", info="auth-v1")
 *   encKey  = HKDF-SHA256(token, salt="claude-remote", info="enc-v1")
 *
 * Requests carry `X-CR-Auth: v1.<ts>.<nonce>.<hmac>` instead of the bearer
 * token, and bodies travel as AES-256-GCM envelopes
 * (`{"enc": base64(nonce || ciphertext || tag)}`). The token itself never
 * leaves the app, and the tunnel edge only ever sees ciphertext.
 */

const SALT = Buffer.from('claude-remote');
const AUTH_INFO = Buffer.from('auth-v1');
const ENC_INFO = Buffer.from('enc-v1');

const AUTH_VERSION = 'v1';
const CLOCK_SKEW_MS = 5 * 60_000;
const seenNonces = new Map();

function hkdf(token, info) {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(token, 'utf8'), SALT, info, 32));
}

export function deriveKeys(token) {
  return { authKey: hkdf(token, AUTH_INFO), encKey: hkdf(token, ENC_INFO) };
}

/**
 * Verify a signed request. The signature covers the timestamp, nonce, method
 * and raw request target, so it cannot be replayed against another route.
 */
export function verifyAuthHeader(req, authKey, now = Date.now()) {
  const header = req.headers['x-cr-auth'];
  if (typeof header !== 'string') return false;
  const parts = header.split('.');
  if (parts.length !== 4 || parts[0] !== AUTH_VERSION) return false;
  const [, tsRaw, nonce, sigHex] = parts;
  if (!/^[0-9]{1,12}$/.test(tsRaw)) return false;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(nonce)) return false;
  if (!/^[0-9a-f]{64}$/i.test(sigHex)) return false;

  const ts = Number(tsRaw);
  if (!Number.isFinite(ts) || Math.abs(now - ts * 1000) > CLOCK_SKEW_MS) return false;
  if (seenNonces.has(nonce)) return false;

  const message = `${tsRaw}\n${nonce}\n${req.method}\n${req.url}`;
  const expected = crypto.createHmac('sha256', authKey).update(message).digest();
  const given = Buffer.from(sigHex, 'hex');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return false;

  seenNonces.set(nonce, now + CLOCK_SKEW_MS * 2);
  if (seenNonces.size > 4096) {
    for (const [key, expiry] of seenNonces) {
      if (expiry < now) seenNonces.delete(key);
    }
  }
  return true;
}

export function seal(encKey, aad, plaintext) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64');
}

export function open(encKey, aad, envelope) {
  const buf = Buffer.from(String(envelope), 'base64');
  if (buf.length < 12 + 16) throw new Error('ciphertext too short');
  const nonce = buf.subarray(0, 12);
  const tag = buf.subarray(buf.length - 16);
  const ciphertext = buf.subarray(12, buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, nonce);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/** AAD binds a ciphertext to the request it belongs to. */
export function aadFor(req) {
  return `${req.method} ${req.url}`;
}

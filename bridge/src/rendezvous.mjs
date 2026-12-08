import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

/**
 * Stable discovery for the changing quick-tunnel URL.
 *
 * A DuckDNS TXT record holds the current tunnel URL, encrypted with a key
 * derived from the pairing token (HKDF info "rdv-v1"). The record itself is
 * public, but only the app can decrypt it; the DuckDNS account token never
 * leaves this machine and is never published.
 *
 * The TXT value is `v1.<base64url(nonce || AES-256-GCM ciphertext || tag)>`.
 * Its AAD is `rdv-v1|<name>.duckdns.org`, so a record cannot be replayed under
 * another name.
 */

const SALT = Buffer.from('claude-remote');
const RDV_INFO = Buffer.from('rdv-v1');
const RDV_TOPIC_INFO = Buffer.from('rdv-topic-v1');
const ENVELOPE_VERSION = 'v1';
const DUCKDNS_SUFFIX = '.duckdns.org';
const DEFAULT_API = 'https://www.duckdns.org';
const DEFAULT_NTFY_API = 'https://ntfy.sh';
const TOKEN_FILE = 'duckdns-token';
const REQUEST_TIMEOUT_MS = 15_000;

// Only the TXT record is used. Without an explicit `ip`, DuckDNS would publish
// the update request's source address in the A record; this RFC 5737 address
// keeps a real address (home or WARP exit) out of public DNS.
const A_RECORD_PLACEHOLDER = '192.0.2.1';

export function normalizeDuckDnsName(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('DuckDNS name is required');
  }
  let name = value.trim().toLowerCase();
  name = name.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (name.endsWith(DUCKDNS_SUFFIX)) name = name.slice(0, -DUCKDNS_SUFFIX.length);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
    throw new Error(`invalid DuckDNS name: ${value}`);
  }
  return name;
}

export function duckDnsHost(name) {
  return `${normalizeDuckDnsName(name)}${DUCKDNS_SUFFIX}`;
}

export function rendezvousAad(host) {
  return `rdv-v1|${host.toLowerCase()}`;
}

// Addresses on virtual adapters (WARP, a VPN TUN, Hyper-V, WSL…) are not
// reachable from the phone; leaving them in would only slow the LAN probe.
const VIRTUAL_IFACE =
  /(loopback|warp|aether|wireguard|vpn|tap|tun|vethernet|hyper-v|virtualbox|vmware|tailscale|zerotier)/i;

/** LAN HTTP origins the phone can try before falling back to the tunnel. */
export function localHttpUrls(port) {
  const urls = [];
  for (const [name, infos] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL_IFACE.test(name)) continue;
    for (const info of infos ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('169.254.')) continue;
      urls.push(`http://${info.address}:${port}`);
    }
  }
  return [...new Set(urls)];
}

/**
 * The sealed value the app reads. It carries the current tunnel URL and the
 * LAN origins, so the phone can try the direct path first and needs no URL or
 * mode setting. DuckDNS/ntfy only ever see the ciphertext.
 */
export function rendezvousPayload({ tunnelUrl, lan = [], ts = Date.now() }) {
  if (!/^https:\/\/[^/]+/i.test(String(tunnelUrl))) {
    throw new Error('a https tunnel URL is required');
  }
  const addresses = (typeof lan === 'function' ? lan() : lan)
    .filter((value) => typeof value === 'string' && /^https?:\/\/[^/\s]+/i.test(value));
  return JSON.stringify({
    v: 1,
    ts,
    url: tunnelUrl,
    lan: [...new Set(addresses)].slice(0, 3),
  });
}

export function deriveRendezvousKey(token) {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(token, 'utf8'), SALT, RDV_INFO, 32));
}

/**
 * The ntfy.sh topic is derived from the pairing token, so the user only has to
 * enter one secret in the app. 12 bytes of HKDF output make it unguessable.
 */
export function deriveNtfyTopic(token) {
  if (!token) throw new Error('pairing token is required');
  const key = Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(token, 'utf8'), SALT, RDV_TOPIC_INFO, 32),
  );
  return `cr-${key.subarray(0, 12).toString('base64url')}`;
}

export function ntfyAad(topic) {
  return `rdv-v1|ntfy|${topic}`;
}

export function sealRendezvous(key, aad, plaintext) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return `${ENVELOPE_VERSION}.` +
    Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64url');
}

export function openRendezvous(key, aad, envelope) {
  const raw = String(envelope).trim();
  if (!raw.startsWith(`${ENVELOPE_VERSION}.`)) throw new Error('unsupported envelope version');
  const buffer = Buffer.from(raw.slice(ENVELOPE_VERSION.length + 1), 'base64url');
  if (buffer.length < 12 + 16) throw new Error('ciphertext too short');
  const nonce = buffer.subarray(0, 12);
  const tag = buffer.subarray(buffer.length - 16);
  const ciphertext = buffer.subarray(12, buffer.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function duckDnsTokenFile(stateDir) {
  return path.join(stateDir, TOKEN_FILE);
}

/** Environment wins so the token can stay out of the state dir if preferred. */
export function readDuckDnsToken(stateDir) {
  const fromEnv = process.env.DUCKDNS_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    return fs.readFileSync(duckDnsTokenFile(stateDir), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

function decodeChunked(body) {
  let out = '';
  let rest = body;
  while (rest.length) {
    const lineEnd = rest.indexOf('\r\n');
    if (lineEnd === -1) break;
    const size = Number.parseInt(rest.slice(0, lineEnd), 16);
    if (!Number.isFinite(size) || size <= 0) break;
    out += rest.slice(lineEnd + 2, lineEnd + 2 + size);
    rest = rest.slice(lineEnd + 2 + size + 2);
  }
  return out;
}

async function requestThroughProxy(proxyUrl, targetUrl, {
  method = 'GET',
  headers = {},
  body = null,
} = {}) {
  const proxy = new URL(proxyUrl);
  const target = new URL(targetUrl);
  const payload = body == null ? null : Buffer.from(String(body), 'utf8');
  const port = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80));

  const socket = await new Promise((resolve, reject) => {
    const s = net.connect({ host: proxy.hostname, port });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error('proxy connection timed out'));
    }, REQUEST_TIMEOUT_MS);
    s.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    s.once('connect', () => {
      const hostPort = `${target.hostname}:${target.port || 443}`;
      s.write(`CONNECT ${hostPort} HTTP/1.1\r\nHost: ${hostPort}\r\n\r\n`);
      let buffer = Buffer.alloc(0);
      const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        const end = buffer.indexOf('\r\n\r\n');
        if (end === -1) return;
        s.off('data', onData);
        clearTimeout(timer);
        const status = Number(buffer.subarray(0, end).toString().split(' ')[1]);
        if (status !== 200) {
          s.destroy();
          reject(new Error(`proxy CONNECT returned ${status}`));
          return;
        }
        const rest = buffer.subarray(end + 4);
        if (rest.length) s.unshift(rest);
        resolve(s);
      };
      s.on('data', onData);
    });
  });

  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, servername: target.hostname });
    const timer = setTimeout(() => {
      secure.destroy();
      reject(new Error('DuckDNS request timed out'));
    }, REQUEST_TIMEOUT_MS);
    secure.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    secure.once('secureConnect', () => {
      const lines = [
        `${method} ${target.pathname}${target.search} HTTP/1.1`,
        `Host: ${target.host}`,
        'User-Agent: claude-remote-bridge',
        'Connection: close',
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      ];
      if (payload) lines.push(`Content-Length: ${payload.length}`);
      secure.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (payload) secure.write(payload);
    });
    let raw = '';
    secure.on('data', (chunk) => {
      raw += chunk.toString('latin1');
    });
    secure.once('close', () => {
      clearTimeout(timer);
      const end = raw.indexOf('\r\n\r\n');
      if (end === -1) {
        resolve({ status: 0, body: raw });
        return;
      }
      const head = raw.slice(0, end);
      const status = Number(head.split('\r\n')[0].split(' ')[1] || 0);
      let body = raw.slice(end + 4);
      if (/transfer-encoding:\s*chunked/i.test(head)) body = decodeChunked(body);
      resolve({ status, body });
    });
  });
}

async function httpsRequest(targetUrl, {
  method = 'GET',
  headers = {},
  body = null,
} = {}, proxyUrl = null) {
  if (proxyUrl) return requestThroughProxy(proxyUrl, targetUrl, { method, headers, body });
  const res = await fetch(targetUrl, {
    method,
    headers: { 'user-agent': 'claude-remote-bridge', ...headers },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return { status: res.status, body: await res.text() };
}

async function httpsGet(targetUrl, proxyUrl) {
  return httpsRequest(targetUrl, {}, proxyUrl);
}

function isLoopback(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

function duckDnsApiBase() {
  return process.env.DUCKDNS_API || DEFAULT_API;
}

function ntfyApiBase() {
  return process.env.NTFY_API || DEFAULT_NTFY_API;
}

/**
 * Publish the tunnel URL to DuckDNS. `pairingToken` encrypts the value the app
 * reads; `duckdnsToken` authenticates the update and stays local.
 */
export async function publishRendezvous({
  name,
  pairingToken,
  duckdnsToken,
  tunnelUrl,
  lan = [],
  proxy = null,
  apiBase = duckDnsApiBase(),
  log = console,
}) {
  if (!pairingToken) throw new Error('pairing token is required');
  if (!duckdnsToken) throw new Error('DuckDNS token is required');

  const host = duckDnsHost(name);
  const envelope = sealRendezvous(
    deriveRendezvousKey(pairingToken),
    rendezvousAad(host),
    rendezvousPayload({ tunnelUrl, lan }),
  );
  const update = new URL('/update', apiBase);

  // A loopback API is used by tests; do not send it through the WARP proxy.
  const proxyUrl = proxy && !isLoopback(update.hostname) ? proxy : null;

  async function send(params) {
    const url = new URL('/update', apiBase);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const res = await httpsGet(url.toString(), proxyUrl);
    const body = res.body.trim();
    if (res.status !== 200 || body.toUpperCase() !== 'OK') {
      const detail = body ? body.slice(0, 60) : `HTTP ${res.status}`;
      throw new Error(`DuckDNS rejected the update: ${detail}`);
    }
  }

  const domains = normalizeDuckDnsName(name);
  // DuckDNS ignores `txt` when `ip` is in the same request, and a TXT-only
  // update auto-detects the source address for the A record. Send the TXT
  // first, then pin A last so the updater's IP is never published.
  await send({ domains, token: duckdnsToken, txt: envelope });
  await send({ domains, token: duckdnsToken, ip: A_RECORD_PLACEHOLDER });
  log.log(`[bridge] DuckDNS TXT updated: ${host} -> current tunnel (encrypted)`);
  return { host, envelope };
}

/**
 * Publish now, then every `intervalMs`; failed publishes retry after a minute.
 * Returns a controller so the bridge can stop the loop on shutdown.
 */
export function startRendezvousPublisher({
  name,
  pairingToken,
  duckdnsToken,
  tunnelUrl,
  lan = [],
  proxy = null,
  apiBase = duckDnsApiBase(),
  intervalMs = 6 * 60 * 60_000,
  retryMs = 60_000,
  log = console,
}) {
  const host = duckDnsHost(name);
  let timer = null;
  let closed = false;
  let lastError = null;
  // The bridge may restart its tunnel on a new URL; later refreshes must
  // publish that one, not the URL captured at startup.
  let currentUrl = tunnelUrl;

  async function publish(url = currentUrl) {
    if (closed) return false;
    currentUrl = url;
    try {
      await publishRendezvous({
        name,
        pairingToken,
        duckdnsToken,
        tunnelUrl: url,
        lan,
        proxy,
        apiBase,
        log,
      });
      lastError = null;
      return true;
    } catch (err) {
      lastError = err;
      log.warn(`[bridge] DuckDNS publish failed: ${err.message}`);
      return false;
    }
  }

  async function loop() {
    if (closed) return;
    const ok = await publish();
    if (closed) return;
    timer = setTimeout(loop, ok ? intervalMs : retryMs);
    timer.unref?.();
  }

  log.log(`[bridge] stable discovery name: ${host}`);
  loop();

  return {
    host,
    publish,
    get lastError() {
      return lastError;
    },
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

/**
 * Publish the tunnel URL to the token-derived ntfy.sh topic. ntfy.sh's free
 * public server caches messages for about 12 hours; the loop refreshes every
 * 6 hours, so a running bridge always leaves at least one readable message.
 */
export async function publishNtfy({
  pairingToken,
  tunnelUrl,
  lan = [],
  proxy = null,
  apiBase = ntfyApiBase(),
  log = console,
}) {
  if (!pairingToken) throw new Error('pairing token is required');

  const topic = deriveNtfyTopic(pairingToken);
  const envelope = sealRendezvous(
    deriveRendezvousKey(pairingToken),
    ntfyAad(topic),
    rendezvousPayload({ tunnelUrl, lan }),
  );
  const target = new URL(`/${topic}`, apiBase);
  const proxyUrl = proxy && !isLoopback(target.hostname) ? proxy : null;
  const res = await httpsRequest(target.toString(), {
    method: 'POST',
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache': 'yes',
    },
    body: envelope,
  }, proxyUrl);
  if (res.status !== 200) {
    const detail = res.body.trim().slice(0, 80) || `HTTP ${res.status}`;
    throw new Error(`ntfy rejected the update: ${detail}`);
  }
  log.log('[bridge] ntfy.sh rendezvous updated (topic derived from the pairing token)');
  return { topic, envelope };
}

export function startNtfyPublisher({
  pairingToken,
  tunnelUrl,
  lan = [],
  proxy = null,
  apiBase = ntfyApiBase(),
  intervalMs = 6 * 60 * 60_000,
  retryMs = 60_000,
  log = console,
}) {
  let timer = null;
  let closed = false;
  let lastError = null;
  let currentUrl = tunnelUrl;

  async function publish(url = currentUrl) {
    if (closed) return false;
    currentUrl = url;
    try {
      await publishNtfy({ pairingToken, tunnelUrl: url, lan, proxy, apiBase, log });
      lastError = null;
      return true;
    } catch (err) {
      lastError = err;
      log.warn(`[bridge] ntfy publish failed: ${err.message}`);
      return false;
    }
  }

  async function loop() {
    if (closed) return;
    const ok = await publish();
    if (closed) return;
    timer = setTimeout(loop, ok ? intervalMs : retryMs);
    timer.unref?.();
  }

  log.log('[bridge] ntfy.sh discovery enabled (no account needed)');
  loop();

  return {
    publish,
    get lastError() {
      return lastError;
    },
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

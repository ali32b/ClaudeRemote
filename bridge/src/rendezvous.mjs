import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { requestViaProxy } from './http-proxy.mjs';
import { requestUrl } from './http-client.mjs';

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
const REQUEST_TIMEOUT_MS = 10_000;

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

async function httpsRequest(targetUrl, {
  method = 'GET',
  headers = {},
  body = null,
} = {}, proxyUrl = null) {
  const allHeaders = { 'user-agent': 'claude-remote-bridge', ...headers };
  if (proxyUrl) {
    return requestViaProxy(proxyUrl, targetUrl, {
      method,
      headers: allHeaders,
      body,
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
  }
  return requestUrl(targetUrl, {
    method,
    headers: allHeaders,
    body,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Log a repeated publish failure once, then only when the message changes or
 * the throttle window passes. A blocked discovery channel (DuckDNS is DNS
 * filtered on some carriers) would otherwise write a line every minute and
 * bury the rest of the bridge log.
 */
function failureReporter({ log, prefix, throttleMs }) {
  let lastMessage = null;
  let lastAt = 0;
  let suppressed = 0;
  return {
    report(err) {
      const message = err?.message || String(err);
      const now = Date.now();
      if (message === lastMessage && now - lastAt < throttleMs) {
        suppressed += 1;
        return;
      }
      const note = suppressed > 0 ? ` (${suppressed} similar failures since)` : '';
      log?.warn?.(`${prefix}${message}${note}`);
      lastMessage = message;
      lastAt = now;
      suppressed = 0;
    },
    reset() {
      lastMessage = null;
      lastAt = 0;
      suppressed = 0;
    },
  };
}

function isLoopback(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

/**
 * Send a request through `proxy` (a URL, or a function returning the current
 * proxy URL so a restarted WARP sidecar is picked up), falling back to a
 * direct request when the proxy cannot carry it. Discovery must keep working
 * when a local VPN/proxy sidecar dies while the network itself is fine.
 */
export async function requestWithFallback(targetUrl, options = {}, {
  proxy = null,
  request = httpsRequest,
  log = null,
} = {}) {
  const target = new URL(targetUrl);
  const value = typeof proxy === 'function' ? proxy() : proxy;
  const proxyUrl = value && !isLoopback(target.hostname) ? String(value) : null;
  if (!proxyUrl) return request(targetUrl, options, null);
  try {
    return await request(targetUrl, options, proxyUrl);
  } catch (err) {
    log?.warn?.(`[bridge] proxy ${proxyUrl} failed (${err.message}); trying directly`);
    return request(targetUrl, options, null);
  }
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
  async function send(params) {
    const url = new URL('/update', apiBase);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    // A loopback API is used by tests; requestWithFallback skips the proxy for it.
    const res = await requestWithFallback(url.toString(), {}, { proxy, log });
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
 * Publish now, then every `intervalMs`; a failed publish (including one
 * triggered by a new tunnel URL) retries soon with exponential backoff. Returns
 * a controller so the bridge can stop the loop on shutdown.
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
  retryMs = 30_000,
  maxRetryMs = 10 * 60_000,
  attempts = 2,
  attemptDelayMs = 1_500,
  logThrottleMs = 5 * 60_000,
  log = console,
}) {
  const host = duckDnsHost(name);
  const failures = failureReporter({
    log,
    prefix: '[bridge] DuckDNS publish failed: ',
    throttleMs: logThrottleMs,
  });
  let timer = null;
  let closed = false;
  let lastError = null;
  let retryDelay = retryMs;
  // The bridge may restart its tunnel on a new URL; later refreshes must
  // publish that one, not the URL captured at startup. Publishes are
  // serialized and always send the newest URL, so a slow old publish can
  // never overwrite the record after a newer one.
  let currentUrl = tunnelUrl;
  let queue = Promise.resolve();

  function schedule(delay) {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void publish();
    }, delay);
    timer.unref?.();
  }

  function publish(url = currentUrl) {
    if (closed) return Promise.resolve(false);
    currentUrl = url;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const run = async () => {
      if (closed) return false;
      const target = currentUrl;
      let error = null;
      for (let attempt = 1; attempt <= attempts && !closed; attempt += 1) {
        try {
          await publishRendezvous({
            name,
            pairingToken,
            duckdnsToken,
            tunnelUrl: target,
            lan,
            proxy,
            apiBase,
            log,
          });
          if (closed) return true;
          lastError = null;
          failures.reset();
          retryDelay = retryMs;
          schedule(intervalMs);
          return true;
        } catch (err) {
          error = err;
          // A newer URL is already queued; let it go out instead of retrying
          // this one.
          if (attempt < attempts && currentUrl === target && !closed) {
            await sleep(attemptDelayMs * attempt);
          }
        }
      }
      if (closed) return false;
      lastError = error;
      failures.report(error);
      if (currentUrl === target) {
        schedule(retryDelay);
        retryDelay = Math.min(maxRetryMs, retryDelay * 2);
      }
      return false;
    };
    const next = queue.then(run, run);
    queue = next.then(() => {}, () => {});
    return next;
  }

  log.log(`[bridge] stable discovery name: ${host}`);
  void publish();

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
  const res = await requestWithFallback(target.toString(), {
    method: 'POST',
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache': 'yes',
    },
    body: envelope,
  }, { proxy, log });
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
  retryMs = 15_000,
  maxRetryMs = 2 * 60_000,
  attempts = 2,
  attemptDelayMs = 1_500,
  logThrottleMs = 5 * 60_000,
  log = console,
}) {
  const failures = failureReporter({
    log,
    prefix: '[bridge] ntfy publish failed: ',
    throttleMs: logThrottleMs,
  });
  let timer = null;
  let closed = false;
  let lastError = null;
  let retryDelay = retryMs;
  let currentUrl = tunnelUrl;
  let queue = Promise.resolve();

  function schedule(delay) {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void publish();
    }, delay);
    timer.unref?.();
  }

  function publish(url = currentUrl) {
    if (closed) return Promise.resolve(false);
    currentUrl = url;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const run = async () => {
      if (closed) return false;
      const target = currentUrl;
      let error = null;
      for (let attempt = 1; attempt <= attempts && !closed; attempt += 1) {
        try {
          await publishNtfy({ pairingToken, tunnelUrl: target, lan, proxy, apiBase, log });
          if (closed) return true;
          lastError = null;
          failures.reset();
          retryDelay = retryMs;
          schedule(intervalMs);
          return true;
        } catch (err) {
          error = err;
          if (attempt < attempts && currentUrl === target && !closed) {
            await sleep(attemptDelayMs * attempt);
          }
        }
      }
      if (closed) return false;
      lastError = error;
      failures.report(error);
      if (currentUrl === target) {
        schedule(retryDelay);
        retryDelay = Math.min(maxRetryMs, retryDelay * 2);
      }
      return false;
    };
    const next = queue.then(run, run);
    queue = next.then(() => {}, () => {});
    return next;
  }

  log.log('[bridge] ntfy.sh discovery enabled (no account needed)');
  void publish();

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

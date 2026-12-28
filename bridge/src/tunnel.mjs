import { spawn } from 'node:child_process';
import net from 'node:net';
import { requestViaProxy } from './http-proxy.mjs';

// Cloudflare's own API host (https://api.trycloudflare.com/tunnel) appears in
// cloudflared's error output. It is not a tunnel and must never be taken for
// one: doing so publishes a dead URL to every discovery channel.
const URL_RE = /https:\/\/([a-z0-9][a-z0-9-]*)\.trycloudflare\.com/gi;
const RESERVED_HOSTS = new Set(['api', 'www', 'update', 'dash', 'developers', 'docs']);
const QUICK_TUNNEL_API = 'https://api.trycloudflare.com/tunnel';
const QUICK_TUNNEL_HOST = /^[a-z0-9][a-z0-9-]*\.trycloudflare\.com$/i;
const RATE_LIMIT_RETRY_FALLBACK_MS = 5 * 60_000;

function isQuickTunnelHost(host) {
  return QUICK_TUNNEL_HOST.test(host) && !RESERVED_HOSTS.has(host.split('.')[0].toLowerCase());
}

function parseRetryAfter(value) {
  if (value == null) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * True when cloudflared's metrics endpoint reports at least one ready edge
 * connection (`/ready` answers 200; 503 means zero connections).
 */
export async function tunnelReady(metricsUrl, timeoutMs = 3_000) {
  try {
    const res = await fetch(`${metricsUrl}/ready`, { signal: AbortSignal.timeout(timeoutMs) });
    await res.arrayBuffer();
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Wait until cloudflared reports a ready edge connection. A published quick
 * tunnel URL is not reachable until then; returning early would tell the phone
 * about a dead URL and burn a fresh quick tunnel on the next retry.
 */
export async function waitForTunnelReady(metricsUrl, {
  timeoutMs = 25_000,
  intervalMs = 500,
  probe = tunnelReady,
  isAlive = () => true,
} = {}) {
  if (!metricsUrl) return true;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!isAlive()) return false;
    if (await probe(metricsUrl)) return true;
    if (!isAlive()) return false;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * Watch a quick tunnel's readiness. cloudflared can lose every edge connection
 * and keep running with zero ready connections: the hostname is withdrawn from
 * DNS, the published URL is dead, but the process never exits, so nothing
 * restarts it. After `unhealthyAfterMs` without a ready probe, `onUnhealthy` is
 * called once and the watch stops. Returns a stop function.
 */
export function watchTunnelHealth({
  metricsUrl,
  onUnhealthy,
  intervalMs = 10_000,
  unhealthyAfterMs = 30_000,
  probe = tunnelReady,
  log = console,
}) {
  if (!metricsUrl) return () => {};
  let stopped = false;
  let unreadySince = null;
  let timer = null;

  const tick = async () => {
    if (stopped) return;
    const ready = await probe(metricsUrl);
    if (stopped) return;
    if (ready) {
      unreadySince = null;
    } else if (unreadySince === null) {
      unreadySince = Date.now();
    } else if (Date.now() - unreadySince >= unhealthyAfterMs) {
      stopped = true;
      log.warn(`[bridge] tunnel has had no ready edge connection for ${Math.round(unhealthyAfterMs / 1000)}s; restarting it`);
      try {
        onUnhealthy();
      } catch {}
      return;
    }
    timer = setTimeout(tick, intervalMs);
    timer.unref?.();
  };

  timer = setTimeout(tick, intervalMs);
  timer.unref?.();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
}

/** The first quick-tunnel URL in cloudflared's output, or null. */
export function quickTunnelUrlFrom(text) {
  for (const match of String(text).matchAll(URL_RE)) {
    if (!RESERVED_HOSTS.has(match[1].toLowerCase())) return match[0];
  }
  return null;
}

/**
 * Parse the reply of Cloudflare's quick-tunnel provisioning API
 * (`POST https://api.trycloudflare.com/tunnel`, the same request cloudflared
 * makes). Returns the public URL and the tunnel token cloudflared expects.
 */
export function parseQuickTunnelProvision(status, headers = {}, body = '') {
  if (status !== 200) {
    const err = new Error(`quick tunnel provisioning failed with status ${status}`);
    err.status = status;
    const retryAfterMs = parseRetryAfter(headers?.['retry-after']);
    if (retryAfterMs != null) err.retryAfterMs = retryAfterMs;
    throw err;
  }
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new Error('quick tunnel provisioning returned invalid JSON');
  }
  const result = data?.result;
  const hostname = String(result?.hostname || '');
  if (!data?.success || !isQuickTunnelHost(hostname) || !result?.id || !result?.account_tag || !result?.secret) {
    throw new Error('quick tunnel provisioning returned an incomplete response');
  }
  const token = Buffer.from(JSON.stringify({
    a: result.account_tag,
    t: result.id,
    s: result.secret,
  }), 'utf8').toString('base64');
  return { url: `https://${hostname}`, token };
}

/**
 * Provision a quick tunnel through the API. cloudflared's own provisioning
 * ignores HTTPS_PROXY and gives up no Retry-After, so the bridge asks the API
 * itself (directly or through `proxy`) and then hands the token to
 * cloudflared, which can dial the edge directly or through the loopback
 * forwarder.
 */
export async function provisionQuickTunnel({ proxy = null, timeoutMs = 20_000, request = null } = {}) {
  const headers = {
    'user-agent': 'claude-remote-bridge',
    'content-type': 'application/json',
  };
  const body = '{}';
  let res;
  if (request) {
    res = await request(proxy, QUICK_TUNNEL_API, { method: 'POST', headers, body, timeoutMs });
  } else if (proxy) {
    res = await requestViaProxy(proxy, QUICK_TUNNEL_API, { method: 'POST', headers, body, timeoutMs });
  } else {
    let reply;
    try {
      reply = await fetch(QUICK_TUNNEL_API, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const wrapped = new Error(`quick tunnel provisioning request failed: ${err.message}`);
      wrapped.cause = err;
      throw wrapped;
    }
    res = {
      status: reply.status,
      headers: Object.fromEntries(reply.headers),
      body: await reply.text(),
    };
  }
  return parseQuickTunnelProvision(res.status, res.headers, res.body);
}

/**
 * Try the provisioning API through each candidate proxy in order, then
 * directly. A WARP/proxy exit can be rate-limited when the real IP is not, and
 * a dead local proxy must not stop provisioning when the network itself works.
 * When every route fails, the error with the longest Retry-After is thrown so
 * the bridge backs off long enough for the strictest limiter.
 */
export async function provisionQuickTunnelWithFallback({
  proxy = null,
  proxies = null,
  log = console,
  ...options
} = {}) {
  const candidates = [];
  const add = (value) => {
    if (!value) return;
    const key = String(value);
    if (!candidates.includes(key)) candidates.push(key);
  };
  for (const value of Array.isArray(proxies) ? proxies : []) add(value);
  add(proxy);

  let bestError = null;
  for (const candidate of candidates) {
    try {
      return await provisionQuickTunnel({ ...options, proxy: candidate });
    } catch (err) {
      if (!bestError || (err.retryAfterMs ?? 0) > (bestError.retryAfterMs ?? 0)) bestError = err;
      log?.warn?.(`[bridge] quick tunnel provisioning via ${candidate} failed (${err.message}); trying next route`);
    }
  }
  try {
    return await provisionQuickTunnel({ ...options, proxy: null });
  } catch (err) {
    if (bestError && (bestError.retryAfterMs ?? 0) > (err.retryAfterMs ?? 0)) throw bestError;
    throw err;
  }
}

/** cloudflared arguments for a quick tunnel, with or without a token. */
export function quickTunnelArgs({ port, edgeAddress = null, metricsPort = null, token = null }) {
  const args = ['tunnel', '--no-autoupdate', '--protocol', 'http2'];
  if (edgeAddress) args.push('--edge', edgeAddress);
  if (metricsPort) args.push('--metrics', `127.0.0.1:${metricsPort}`);
  if (token) {
    // Token mode: `run` starts the already-provisioned quick tunnel. Flags
    // above are global tunnel flags and must stay before `run`.
    args.push('run', '--url', `http://127.0.0.1:${port}`, '--token', token);
  } else {
    args.push('--url', `http://127.0.0.1:${port}`);
  }
  return args;
}

/**
 * Start a Cloudflare quick tunnel in front of the local bridge. No account or
 * domain is needed; the URL changes every run. Resolves once cloudflared
 * prints the public URL (or, in token mode, once it has spawned). The caller
 * owns `child` and must kill it on exit.
 *
 * When `edgeAddress` is set, cloudflared dials that loopback address instead
 * of resolving the edge itself, and HTTP/2 is forced because the edge
 * forwarder only relays TCP. This is what makes the tunnel work on filtered
 * networks, where direct edge connections on port 7844 are dropped.
 *
 * When `provisioned` ({url, token} from provisionQuickTunnel) is given, or
 * `provisionProxy` is set, cloudflared starts the already-provisioned tunnel
 * from its token, so reaching the API is independent from reaching the edge.
 */
export async function startQuickTunnel({
  port,
  executable = 'cloudflared',
  edgeAddress,
  provisioned = null,
  provisionProxy = null,
  log = console,
}) {
  let tunnelProvision = provisioned;
  if (!tunnelProvision && provisionProxy) {
    tunnelProvision = await provisionQuickTunnel({ proxy: provisionProxy });
  }

  // A known loopback metrics port lets the bridge ask cloudflared whether it
  // still has ready edge connections (see watchTunnelHealth).
  const metricsPort = await freeLoopbackPort().catch(() => null);
  const metricsUrl = metricsPort ? `http://127.0.0.1:${metricsPort}` : null;
  const args = quickTunnelArgs({
    port,
    edgeAddress,
    metricsPort,
    token: tunnelProvision?.token ?? null,
  });

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      reject(err);
      return;
    }

    let settled = false;
    let tail = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error('cloudflared did not report a URL within 30s'));
    }, 30_000);
    timer.unref?.();

    const succeed = (url) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ url, child, metricsUrl });
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const scan = (chunk) => {
      tail = (tail + chunk.toString()).slice(-4000);
      if (tunnelProvision) return;
      const url = quickTunnelUrlFrom(tail);
      if (url) succeed(url);
    };

    child.stdout.on('data', scan);
    child.stderr.on('data', scan);
    child.on('error', (err) => fail(err));
    child.once('spawn', () => {
      if (tunnelProvision) succeed(tunnelProvision.url);
    });
    child.on('exit', (code) => {
      if (!settled) {
        const last = tail.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop();
        const err = new Error(`cloudflared exited with code ${code}${last ? `: ${last}` : ''}`);
        if (/status 429/.test(tail)) {
          // Cloudflare rate-limits quick-tunnel creation (error 1015); back
          // off instead of retrying every few seconds.
          err.status = 429;
          err.retryAfterMs = RATE_LIMIT_RETRY_FALLBACK_MS;
        }
        fail(err);
      } else {
        log.log(`[bridge] tunnel closed (code ${code})`);
      }
    });
  });
}

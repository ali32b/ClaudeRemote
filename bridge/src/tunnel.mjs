import { spawn } from 'node:child_process';
import net from 'node:net';

// Cloudflare's own API host (https://api.trycloudflare.com/tunnel) appears in
// cloudflared's error output. It is not a tunnel and must never be taken for
// one: doing so publishes a dead URL to every discovery channel.
const URL_RE = /https:\/\/([a-z0-9][a-z0-9-]*)\.trycloudflare\.com/gi;
const RESERVED_HOSTS = new Set(['api', 'www', 'update', 'dash', 'developers', 'docs']);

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
 * Start a Cloudflare quick tunnel in front of the local bridge. No account or
 * domain is needed; the URL changes every run. Resolves once cloudflared
 * prints the public URL. The caller owns `child` and must kill it on exit.
 *
 * When `edgeAddress` is set, cloudflared dials that loopback address instead
 * of resolving the edge itself, and HTTP/2 is forced because the edge
 * forwarder only relays TCP. This is what makes the tunnel work on filtered
 * networks, where direct edge connections on port 7844 are dropped.
 */
export async function startQuickTunnel({ port, executable = 'cloudflared', edgeAddress, log = console }) {
  // A known loopback metrics port lets the bridge ask cloudflared whether it
  // still has ready edge connections (see watchTunnelHealth).
  const metricsPort = await freeLoopbackPort().catch(() => null);
  const metricsUrl = metricsPort ? `http://127.0.0.1:${metricsPort}` : null;

  return new Promise((resolve, reject) => {
    const args = ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'];
    if (edgeAddress) args.push('--edge', edgeAddress, '--protocol', 'http2');
    if (metricsUrl) args.push('--metrics', `127.0.0.1:${metricsPort}`);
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

    const scan = (chunk) => {
      tail = (tail + chunk.toString()).slice(-4000);
      const url = quickTunnelUrlFrom(tail);
      if (url && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ url, child, metricsUrl });
      }
    };

    child.stdout.on('data', scan);
    child.stderr.on('data', scan);
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`cloudflared exited with code ${code}`));
      } else {
        log.log(`[bridge] tunnel closed (code ${code})`);
      }
    });
  });
}

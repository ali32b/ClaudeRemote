import { spawn } from 'node:child_process';

// Cloudflare's own API host (https://api.trycloudflare.com/tunnel) appears in
// cloudflared's error output. It is not a tunnel and must never be taken for
// one: doing so publishes a dead URL to every discovery channel.
const URL_RE = /https:\/\/([a-z0-9][a-z0-9-]*)\.trycloudflare\.com/gi;
const RESERVED_HOSTS = new Set(['api', 'www', 'update', 'dash', 'developers', 'docs']);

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
export function startQuickTunnel({ port, executable = 'cloudflared', edgeAddress, log = console }) {
  return new Promise((resolve, reject) => {
    const args = ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'];
    if (edgeAddress) args.push('--edge', edgeAddress, '--protocol', 'http2');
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
        resolve({ url, child });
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

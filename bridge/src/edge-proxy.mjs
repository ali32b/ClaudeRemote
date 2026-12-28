import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';

/**
 * Cloudflare publishes the tunnel edge addresses as SRV records, which some
 * filtered networks cannot resolve and whose TLS handshake is dropped on port
 * 7844. cloudflared itself has no upstream-proxy option, so this forwarder
 * accepts cloudflared's edge connections on loopback and relays each one as an
 * HTTP CONNECT through a proxy that can reach the edge (for example a WARP
 * client). The edge IP is passed through unchanged: SNI-routing proxies that
 * re-dial the sniffed name break cloudflared, because h2.cftunnel.com has no
 * address record of its own.
 */

export const EDGE_IPS = [
  // region1.v2.argotunnel.com
  '198.41.192.167', '198.41.192.67', '198.41.192.57', '198.41.192.107',
  '198.41.192.27', '198.41.192.7', '198.41.192.227', '198.41.192.47',
  '198.41.192.37', '198.41.192.77',
  // region2.v2.argotunnel.com
  '198.41.200.13', '198.41.200.193', '198.41.200.33', '198.41.200.233',
  '198.41.200.53', '198.41.200.63', '198.41.200.113', '198.41.200.73',
  '198.41.200.43', '198.41.200.23',
];

/** Parse http://user:pass@host:port (or a bare host:port) into a proxy spec. */
export function parseProxy(value) {
  const raw = String(value).includes('://') ? String(value) : `http://${value}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`invalid proxy URL: ${value}`);
  }
  if (url.protocol !== 'http:') throw new Error(`unsupported proxy protocol: ${url.protocol}`);
  const port = Number(url.port || 80);
  if (!url.hostname || !Number.isInteger(port) || port <= 0) throw new Error(`invalid proxy URL: ${value}`);
  return {
    host: url.hostname,
    port,
    auth: url.username || url.password
      ? 'Basic ' + Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')
      : null,
  };
}

/** A TLS handshake with the edge on port 7844 (the exact path cloudflared uses). */
function probeEdgeTls(ip, { port, servername, timeoutMs }) {
  return new Promise((resolve) => {
    const socket = tls.connect({
      host: ip,
      port,
      servername,
      // The edge presents its own certificate; only reachability matters here.
      rejectUnauthorized: false,
      timeout: timeoutMs,
    });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch {}
      resolve(ok);
    };
    socket.once('secureConnect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

/**
 * True when Cloudflare's tunnel edge on TCP 7844 is directly reachable from
 * this network (TLS completes). When it is, the WARP sidecar is unnecessary;
 * when it is not (filtered networks such as Iran), the edge must go through
 * Aether/WARP.
 */
export async function directEdgeReachable({
  ips = EDGE_IPS.slice(0, 4),
  port = 7844,
  servername = 'h2.cftunnel.com',
  timeoutMs = 3_000,
  probe = probeEdgeTls,
} = {}) {
  if (!ips.length) return false;
  return new Promise((resolve) => {
    let settled = false;
    let pending = ips.length;
    for (const ip of ips) {
      Promise.resolve()
        .then(() => probe(ip, { port, servername, timeoutMs }))
        .catch(() => false)
        .then((ok) => {
          if (settled) return;
          if (ok) {
            settled = true;
            resolve(true);
            return;
          }
          pending -= 1;
          if (pending === 0) {
            settled = true;
            resolve(false);
          }
        });
    }
  });
}

/**
 * Start the loopback edge forwarder. Resolves with { port, close } once it is
 * listening on a free port.
 */
export function startEdgeForwarder({ proxy, edgePort = 7844, log = console }) {
  const target = parseProxy(proxy);
  const sockets = new Set();
  let next = 0;

  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});

    const edge = EDGE_IPS[next++ % EDGE_IPS.length];
    const destination = `${edge}:${edgePort}`;
    const headers = { Host: destination };
    if (target.auth) headers['Proxy-Authorization'] = target.auth;

    const req = http.request({
      host: target.host,
      port: target.port,
      method: 'CONNECT',
      path: destination,
      headers,
      agent: false,
      timeout: 15_000,
    });
    req.on('connect', (res, upstream) => {
      if (res.statusCode !== 200) {
        client.destroy();
        upstream.destroy();
        return;
      }
      upstream.setNoDelay(true);
      client.setNoDelay(true);
      client.pipe(upstream);
      upstream.pipe(client);
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
    });
    req.on('timeout', () => req.destroy(new Error('edge proxy timeout')));
    req.on('error', () => client.destroy());
    req.end();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      log.log(`[bridge] edge forwarder: 127.0.0.1:${port} -> Cloudflare edge via ${target.host}:${target.port}`);
      resolve({
        port,
        close() {
          server.close();
          for (const socket of sockets) socket.destroy();
        },
      });
    });
  });
}

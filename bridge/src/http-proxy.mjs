import net from 'node:net';
import tls from 'node:tls';

/**
 * Minimal HTTPS request over an HTTP CONNECT proxy. Used for DuckDNS/ntfy
 * rendezvous updates and for Cloudflare quick-tunnel provisioning, where the
 * network may only allow outbound traffic through a local proxy (Karing,
 * Aether/WARP, ...).
 */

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

function parseResponse(raw) {
  const end = raw.indexOf('\r\n\r\n');
  if (end === -1) return { status: 0, headers: {}, body: raw };
  const lines = raw.slice(0, end).split('\r\n');
  const status = Number(lines[0].split(' ')[1] || 0);
  const headers = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
  }
  let body = raw.slice(end + 4);
  if (/chunked/i.test(headers['transfer-encoding'] || '')) body = decodeChunked(body);
  // The raw string was collected as latin1 so bytes survive; decode as UTF-8.
  return { status, headers, body: Buffer.from(body, 'latin1').toString('utf8') };
}

/**
 * Send an HTTPS request to `targetUrl` through the HTTP CONNECT `proxyUrl`.
 * Resolves with { status, headers, body } where `headers` is a lowercase map.
 */
export async function requestViaProxy(proxyUrl, targetUrl, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = 15_000,
} = {}) {
  const proxy = new URL(String(proxyUrl).includes('://') ? String(proxyUrl) : `http://${proxyUrl}`);
  const target = new URL(targetUrl);
  if (target.protocol !== 'https:') throw new Error('proxy requests require an https target');
  const proxyPort = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80));
  const proxyHost = proxy.hostname.replace(/^\[|\]$/g, '');
  const payload = body == null ? null : Buffer.from(String(body), 'utf8');
  const proxyAuth = proxy.username || proxy.password
    ? 'Basic ' + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')
    : null;

  const socket = await new Promise((resolve, reject) => {
    const s = net.connect({ host: proxyHost, port: proxyPort });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error('proxy connection timed out'));
    }, timeoutMs);
    s.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    s.once('connect', () => {
      const hostPort = `${target.hostname}:${target.port || 443}`;
      const lines = [`CONNECT ${hostPort} HTTP/1.1`, `Host: ${hostPort}`];
      if (proxyAuth) lines.push(`Proxy-Authorization: ${proxyAuth}`);
      s.write(lines.join('\r\n') + '\r\n\r\n');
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
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      secure.destroy();
      finish(reject, new Error('proxy request timed out'));
    }, timeoutMs);
    secure.once('error', (err) => finish(reject, err));
    secure.once('secureConnect', () => {
      const lines = [
        `${method} ${target.pathname}${target.search} HTTP/1.1`,
        `Host: ${target.host}`,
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
    secure.once('close', () => finish(resolve, parseResponse(raw)));
  });
}
